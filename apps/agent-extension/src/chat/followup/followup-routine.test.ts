// Unit, transcript-folding, persistence, and interactive DOM tests for Follow-Up Routine Cards.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {buildRows, type ToolStep} from '../rows.ts';
import {findMatches, foldOf, turnsOf} from '../view/turns.ts';
import type {Message} from '../messages.ts';
import {
  buildFollowupRoutineInput,
  defaultFutureRunAt,
  followupRRule,
  followupSearchText,
  followupSuggestionOf,
  formatFollowupDateTime,
  fromDateTimeLocalValue,
  isFollowupSuggestionStep,
  isPastTime,
  isSameMinute,
  promptWithReferenceUrl,
  quickTimePresets,
  toDateTimeLocalValue,
} from './followup-routine.ts';
import {
  clearFollowupState,
  FOLLOWUP_STATE_STORAGE_KEY,
  readFollowupState,
  writeFollowupState,
} from './followup-state.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia'] as const) {
  Object.defineProperty(globalThis, name, {
    value: name === 'window' ? browser : browser[name as 'document'],
    configurable: true,
    writable: true,
  });
}
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

function makeStep(overrides: Partial<ToolStep> = {}): ToolStep {
  return {
    kind: 'tool',
    id: 'tc-followup-1',
    name: 'suggest_followup_routine',
    arguments: {
      title: 'Re-check withaux.com Google indexing',
      prompt: 'Open Google Search Console for withaux.com and verify /faq is indexed.',
      runAt: '2026-12-11T15:00:00.000Z',
      reason: 'Google Search Console needs 1–2 days to finish processing indexing data.',
      url: 'https://search.google.com/search-console/index',
    },
    state: 'done',
    result: {
      role: 'toolResult',
      toolCallId: 'tc-followup-1',
      toolName: 'suggest_followup_routine',
      content: [{type: 'text', text: 'Follow-up routine card shown.'}],
      isError: false,
      timestamp: 2200,
      details: {
        kind: 'followup-routine-suggestion',
        title: 'Re-check withaux.com Google indexing',
        prompt: 'Open Google Search Console for withaux.com and verify /faq is indexed.',
        runAt: '2026-12-11T15:00:00.000Z',
        timezone: 'America/Chicago',
        reason: 'Google Search Console needs 1–2 days to finish processing indexing data.',
        url: 'https://search.google.com/search-console/index',
      },
    },
    interactions: [],
    ...overrides,
  };
}

test('followupSuggestionOf extracts valid completed suggestions and ignores running, errored, or malformed calls', () => {
  const suggestion = followupSuggestionOf(makeStep());
  assert.ok(suggestion);
  assert.equal(suggestion.toolCallId, 'tc-followup-1');
  assert.equal(suggestion.title, 'Re-check withaux.com Google indexing');
  assert.equal(suggestion.runAtIso, '2026-12-11T15:00:00.000Z');
  assert.equal(suggestion.url, 'https://search.google.com/search-console/index');
  assert.equal(isFollowupSuggestionStep(makeStep()), true);
  assert.equal(isFollowupSuggestionStep(makeStep({state: 'running'})), false);
  assert.equal(isFollowupSuggestionStep(makeStep({state: 'error'})), false);
  assert.equal(followupSuggestionOf(makeStep({name: 'routine_update'})), undefined);
  assert.equal(followupSuggestionOf(makeStep({arguments: {title: 'No date', prompt: 'x'}, result: undefined})), undefined);
  assert.deepEqual(followupSearchText(makeStep()), [
    'Re-check withaux.com Google indexing',
    'Google Search Console needs 1–2 days to finish processing indexing data.',
    'Open Google Search Console for withaux.com and verify /faq is indexed.',
    'https://search.google.com/search-console/index',
  ]);
});

test('date formatting, local datetime round-trip, presets, RRULE, and routines.create payload', () => {
  const now = new Date(2026, 11, 9, 11, 30, 0);
  const todayEvening = new Date(2026, 11, 9, 16, 0, 0);
  const tomorrowMorning = new Date(2026, 11, 10, 9, 0, 0);
  const twoDays = new Date(2026, 11, 11, 9, 0, 0);
  const nextYear = new Date(2027, 0, 5, 9, 0, 0);

  assert.match(formatFollowupDateTime(todayEvening, now, 'en-US'), /^Today at 4:00\sPM$/);
  assert.match(formatFollowupDateTime(tomorrowMorning, now, 'en-US'), /^Tomorrow at 9:00\sAM$/);
  assert.match(formatFollowupDateTime(twoDays, now, 'en-US'), /Dec 11 at 9:00\sAM$/);
  assert.match(formatFollowupDateTime(nextYear, now, 'en-US'), /2027 at 9:00\sAM$/);

  const presets = quickTimePresets(now);
  assert.deepEqual(presets.map(p => p.id), ['tomorrow', 'two-days', 'next-week']);
  assert.equal(isSameMinute(presets[0]!.at, defaultFutureRunAt(now)), true);
  assert.equal(isPastTime(new Date(now.getTime() - 1_000), now), true);
  assert.equal(isPastTime(tomorrowMorning, now), false);

  const localText = toDateTimeLocalValue(twoDays);
  assert.equal(localText, '2026-12-11T09:00');
  const parsed = fromDateTimeLocalValue(localText);
  assert.ok(parsed);
  assert.equal(isSameMinute(parsed, twoDays), true);
  assert.equal(fromDateTimeLocalValue('2026-02-30T09:00'), undefined);

  assert.equal(followupRRule(new Date('2026-12-11T15:00:00.000Z')), 'DTSTART:20261211T150000Z\nRRULE:FREQ=DAILY;COUNT=1');
  assert.equal(
    promptWithReferenceUrl('Check indexing.', 'https://search.google.com/search-console'),
    'Check indexing.\n\nReference URL: https://search.google.com/search-console',
  );
  assert.equal(
    promptWithReferenceUrl('Open https://search.google.com/search-console and check.', 'https://search.google.com/search-console'),
    'Open https://search.google.com/search-console and check.',
  );

  const payload = buildFollowupRoutineInput({
    accountId: 2,
    title: '  Check indexing  ',
    prompt: '  Check /faq.  ',
    runAt: new Date('2026-12-11T15:00:00.000Z'),
    session: {
      projectId: 'proj-1',
      permissionMode: 'guard',
      model: {provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'high', fastMode: false},
      browserBinding: {profileId: 'Default', browserMode: 'default'},
    },
  });
  assert.deepEqual(payload, {
    accountId: 2,
    environment: 'device',
    type: 'standalone',
    name: 'Check indexing',
    prompt: 'Check /faq.',
    rrule: 'DTSTART:20261211T150000Z\nRRULE:FREQ=DAILY;COUNT=1',
    projectId: 'proj-1',
    browserBinding: {profileId: 'Default', browserMode: 'default'},
    sessionConfig: {
      model: {provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'high', fastMode: false},
      permissionMode: 'guard',
      notificationsEnabled: true,
    },
  });
});

test('followup-state persists scheduled/dismissed per toolCallId and handles corrupt storage safely', () => {
  const store = memoryStorage();
  assert.equal(readFollowupState('tc-1', store), undefined);
  writeFollowupState('tc-1', {
    status: 'scheduled',
    routineId: 'r-99',
    routineName: 'Check indexing',
    runAt: '2026-12-11T15:00:00.000Z',
    revision: 1,
    updatedAt: 1000,
  }, store);
  assert.equal(readFollowupState('tc-1', store)?.status, 'scheduled');
  writeFollowupState('tc-2', {status: 'dismissed', updatedAt: 2000}, store);
  assert.equal(readFollowupState('tc-2', store)?.status, 'dismissed');
  clearFollowupState('tc-1', store);
  assert.equal(readFollowupState('tc-1', store), undefined);
  assert.equal(readFollowupState('tc-2', store)?.status, 'dismissed');

  store.setItem(FOLLOWUP_STATE_STORAGE_KEY, '{broken json');
  assert.equal(readFollowupState('tc-2', store), undefined);
});

test('transcript rows and turn folding keep follow-up cards visible right below the reply without polluting Worked for', () => {
  const futureIso = '2026-12-11T15:00:00.000Z';
  const messages: Message[] = [
    {role: 'user', content: 'Audit Search Console for withaux.com', timestamp: 1000},
    {
      role: 'assistant',
      timestamp: 2000,
      stopReason: 'toolUse',
      content: [
        {type: 'toolCall', id: 'b1', name: 'browser_open', arguments: {url: 'https://search.google.com/search-console'}},
        {
          type: 'toolCall',
          id: 'f1',
          name: 'suggest_followup_routine',
          arguments: {
            title: 'Re-check withaux.com Google indexing',
            prompt: 'Check whether /faq moved to indexed.',
            runAt: futureIso,
            reason: 'Google Search Console needs 1–2 days to finish processing.',
          },
        },
      ],
    },
    {role: 'toolResult', toolCallId: 'b1', toolName: 'browser_open', content: [{type: 'text', text: 'Opened'}], isError: false, timestamp: 2100},
    {
      role: 'toolResult',
      toolCallId: 'f1',
      toolName: 'suggest_followup_routine',
      content: [{type: 'text', text: 'Follow-up routine card shown.'}],
      isError: false,
      details: {
        kind: 'followup-routine-suggestion',
        title: 'Re-check withaux.com Google indexing',
        prompt: 'Check whether /faq moved to indexed.',
        runAt: futureIso,
        timezone: 'America/Chicago',
        reason: 'Google Search Console needs 1–2 days to finish processing.',
      },
      timestamp: 2200,
    },
    {
      role: 'assistant',
      timestamp: 3000,
      stopReason: 'stop',
      content: [{type: 'text', text: 'Setup audit complete. Re-check the Pages report in a day or two.'}],
    },
  ];
  const rows = buildRows(messages, {isStreaming: false, isLatest: true});
  const turns = turnsOf(rows);
  assert.equal(turns.length, 1);
  const fold = foldOf(turns[0]!);
  assert.ok(fold);
  // Worked for summarizes browsing, NOT "used a tool" for suggest_followup_routine
  assert.equal(fold.did, 'Browsed the web');
  const foldedAssistant = fold.folded.find(row => row.type === 'assistant-activity');
  assert.ok(foldedAssistant && foldedAssistant.type === 'assistant-activity');
  assert.equal(foldedAssistant.items.length, 1);
  assert.equal(foldedAssistant.items[0]?.kind, 'content');
  assert.equal(foldedAssistant.followupSuggestions?.length, 1);
  assert.equal(foldedAssistant.followupSuggestions?.[0]?.id, 'f1');

  // ⌘F Find matches text inside the follow-up card
  const found = findMatches(turns, 'withaux.com Google indexing', value => value);
  assert.equal(found.matches.length, 1);
});

let vite: ViteDevServer;
let unmount = () => {};
let act: typeof import('react').act;
let renderRun: (options: {
  step: ToolStep;
  mutate?: (proc: string, input: unknown) => Promise<unknown>;
  openSettings?: (path: string) => void;
  session?: Record<string, unknown>;
  visibilityMode?: import('../view/VisibilityMode.ts').VisibilityMode;
}) => Promise<HTMLElement>;

{
  const {createServer} = await import('vite');
  vite = await createServer({
    configFile: false,
    root: path.join(import.meta.dirname, '../../..'),
    appType: 'custom',
    logLevel: 'error',
    server: {middlewareMode: true, hmr: false, ws: false},
    optimizeDeps: {noDiscovery: true, include: []},
  });
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  await vite.ssrLoadModule('/src/chat/followup/FollowupRoutineCard.tsx');
  const {RunRow, TurnEndContext} = (await vite.ssrLoadModule('/src/chat/view/Run.tsx')) as typeof import('../view/Run.tsx');
  const {RowActionsContext} = (await vite.ssrLoadModule('/src/chat/view/row-actions.ts')) as typeof import('../view/row-actions.ts');
  const {VisibilityModeContext} = (await vite.ssrLoadModule('/src/chat/view/VisibilityMode.ts')) as typeof import('../view/VisibilityMode.ts');
  const {ChatQoLContext} = (await vite.ssrLoadModule('/src/chat/composer/qol-context.ts')) as typeof import('../composer/qol-context.ts');
  const {McpAppChat} = (await vite.ssrLoadModule('/src/chat/mcp/mcp-context.ts')) as typeof import('../mcp/mcp-context.ts');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;

  let host: HTMLElement | undefined;
  let root: ReturnType<typeof createRoot> | undefined;

  unmount = () => {
    if (root) act(() => root!.unmount());
    root = undefined;
    host?.remove();
    host = undefined;
  };

  renderRun = async ({step, mutate, openSettings, session, visibilityMode = 'show-all'}) => {
    unmount();
    host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
    root = createRoot(host);
    const daemon = mutate ? {
      binding: async () => ({accountId: 0, browserProfile: {profileId: 'Profile 1'}}),
      query: async () => undefined,
      mutate,
    } : undefined;
    const chat = session ? {session: {get: () => session, subscribe: () => () => {}}} : null;
    const row = {
      type: 'assistant-activity' as const,
      key: 'agent-run/followup',
      runId: 'followup',
      isStreaming: false,
      sources: {},
      timestamp: Date.now(),
      items: [{kind: 'content' as const, key: 'c1', text: 'Re-check the Pages report in a day or two.'}],
      followupSuggestions: [step],
    };
    const rowActions = {editMessage: async () => {}, rewind: async () => {}, ...(openSettings ? {openSettings} : {})};
    await act(async () => {
      root!.render(
        react.createElement(
          ChatQoLContext,
          {value: {daemon: daemon as never, accountId: 0, ...(openSettings ? {openSettings} : {})}},
          react.createElement(
            McpAppChat,
            {value: chat as never},
            react.createElement(
              VisibilityModeContext,
              {value: visibilityMode},
              react.createElement(
                RowActionsContext,
                {value: rowActions},
                react.createElement(
                  TurnEndContext,
                  {value: 'agent-run/followup'},
                  react.createElement(RunRow, {row}),
                ),
              ),
            ),
          ),
        ),
      );
    });
    return host;
  };
}

after(async () => {
  unmount();
  await vite.close();
});

test('FollowupRoutineCard schedules a one-time routine, persists confirmed state, opens Routines, and supports Undo', async () => {
  browser.localStorage.clear();
  const calls: [string, unknown][] = [];
  const opened: string[] = [];
  const futureIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const step = makeStep({
    id: 'tc-dom-schedule',
    arguments: {
      title: 'Re-check withaux.com Google indexing',
      prompt: 'Verify /faq is indexed.',
      runAt: futureIso,
      reason: 'Google Search Console needs 1–2 days to process data.',
    },
    result: {
      role: 'toolResult',
      toolCallId: 'tc-dom-schedule',
      toolName: 'suggest_followup_routine',
      content: [{type: 'text', text: 'Shown.'}],
      isError: false,
      timestamp: 2200,
      details: {
        kind: 'followup-routine-suggestion',
        title: 'Re-check withaux.com Google indexing',
        prompt: 'Verify /faq is indexed.',
        runAt: futureIso,
        timezone: 'America/Chicago',
        reason: 'Google Search Console needs 1–2 days to process data.',
      },
    },
  });

  const mutate = async (proc: string, input: unknown) => {
    calls.push([proc, input]);
    if (proc === 'routines.create') {
      const given = input as {name: string};
      return {id: 'rt-123', name: given.name, revision: 1, nextRunAt: futureIso};
    }
    return {deleted: true};
  };

  const host = await renderRun({
    step,
    mutate,
    openSettings: target => void opened.push(target),
    session: {
      projectId: 'proj-aux',
      permissionMode: 'guard',
      model: {provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'medium', fastMode: false},
      browserBinding: {profileId: 'Default', browserMode: 'default'},
    },
  });

  // Renders card below assistant reply; nothing mutated before click
  assert.equal(calls.length, 0);
  assert.match(host.textContent ?? '', /Want me to set a routine to handle this on/);
  assert.match(host.textContent ?? '', /Re-check withaux\.com Google indexing/);

  // Open Edit and tweak title
  const editButton = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.includes('Edit'));
  assert.ok(editButton);
  await act(async () => editButton.click());
  const titleInput = host.querySelector<HTMLInputElement>('input[aria-label="Routine title"]');
  assert.ok(titleInput);

  // Pick "In 2 days" preset
  const twoDaysBtn = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'In 2 days');
  assert.ok(twoDaysBtn);
  await act(async () => twoDaysBtn.click());
  assert.equal(twoDaysBtn.getAttribute('aria-pressed'), 'true');

  // Click Set routine
  const setButton = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Set routine');
  assert.ok(setButton);
  await act(async () => setButton.click());

  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], 'routines.create');
  const createdInput = calls[0]![1] as {rrule: string; type: string; projectId: string | null; name: string};
  assert.equal(createdInput.type, 'standalone');
  assert.equal(createdInput.projectId, 'proj-aux');
  assert.match(createdInput.rrule, /^DTSTART:\d{8}T\d{6}Z\nRRULE:FREQ=DAILY;COUNT=1$/);

  // Confirmed state persists across remount (simulated reload)
  const reloaded = await renderRun({step, mutate, openSettings: target => void opened.push(target)});
  assert.match(reloaded.textContent ?? '', /Routine scheduled for/);

  // View in Routines navigates to Settings › Routines
  const viewBtn = Array.from(reloaded.querySelectorAll('button')).find(button => button.textContent?.includes('View in Routines'));
  assert.ok(viewBtn);
  await act(async () => viewBtn.click());
  assert.deepEqual(opened, ['routines']);

  // Undo deletes the routine and restores the pending card
  const undoBtn = Array.from(reloaded.querySelectorAll('button')).find(button => button.textContent?.includes('Undo'));
  assert.ok(undoBtn);
  await act(async () => undoBtn.click());
  assert.equal(calls[1]![0], 'routines.delete');
  assert.deepEqual(calls[1]![1], {accountId: 0, routineId: 'rt-123', revision: 1});
  assert.match(reloaded.textContent ?? '', /Set routine/);
});

test('FollowupRoutineCard dismisses cleanly, persists across reload, and recovers gracefully on past timestamps', async () => {
  browser.localStorage.clear();
  const pastIso = '2025-01-01T15:00:00.000Z';
  const step = makeStep({
    id: 'tc-dom-past-dismiss',
    arguments: {title: 'Old follow-up', prompt: 'Check old item.', runAt: pastIso, reason: 'Needed check earlier.'},
    result: {
      role: 'toolResult',
      toolCallId: 'tc-dom-past-dismiss',
      toolName: 'suggest_followup_routine',
      content: [{type: 'text', text: 'Shown.'}],
      isError: false,
      timestamp: 2200,
      details: {
        kind: 'followup-routine-suggestion',
        title: 'Old follow-up',
        prompt: 'Check old item.',
        runAt: pastIso,
        timezone: 'America/Chicago',
        reason: 'Needed check earlier.',
      },
    },
  });

  const host = await renderRun({step, mutate: async () => ({id: 'r1'})});
  // Shows past-time notice while keeping Set routine ready on a future default (Tomorrow 9 AM)
  assert.match(host.textContent ?? '', /has passed\. Pick a new time to schedule it\./);
  const setButton = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Set routine') as HTMLButtonElement | undefined;
  assert.ok(setButton);
  assert.equal(setButton.disabled, false);

  // Dismiss shows quiet undo strip immediately, then hides completely on chat reload
  const dismissButton = Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === 'Dismiss');
  assert.ok(dismissButton);
  await act(async () => dismissButton.click());
  assert.match(host.textContent ?? '', /Follow-up routine dismissed\./);

  const reloaded = await renderRun({step, mutate: async () => ({id: 'r1'})});
  assert.equal(reloaded.querySelector('.chat-followup'), null);
});
