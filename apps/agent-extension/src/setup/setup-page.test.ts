// Setup drawn in a document: the steps' buttons, the import dialog, Done, and sign-in by code
// (setup.md acceptance 1 to 5, 9 and 10; sign-in.md acceptance 1 to 3).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {kindsOf} from './import.ts';
import {IMPORT_SOURCES, standInSetup, type SetupStandIn} from './stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'history'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
Object.assign(browser.HTMLDialogElement.prototype, {showModal(this: {open: boolean}) { this.open = true; }, close(this: {open: boolean}) { this.open = false; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let unmount = () => {};
let open: (options: SetupStandIn & {isSignedIn?: boolean; onEnv?: (env: ReturnType<typeof standInSetup>) => void}) => Promise<ReturnType<typeof standInSetup> & {went: unknown[][]}>;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {SetupApp, preloadSetupViews} = (await vite.ssrLoadModule('/src/setup/SetupApp.tsx')) as typeof import('./SetupApp.tsx');
  await preloadSetupViews();
  // The stand-in service is plain, whatever roots the build pins (the module SetupApp loads, from the same graph).
  ((await vite.ssrLoadModule('/src/platform/service.ts')) as typeof import('../platform/service.ts')).useServiceTrust([]);
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  open = async options => {
    unmount();
    browser.document.body.innerHTML = '';
    const went: unknown[][] = [];
    const env = Object.assign(standInSetup({...options, go: (...to) => void went.push(to)}), {went});
    options.onEnv?.(env);
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(react.createElement(SetupApp, {env})));
    await settled();
    return env;
  };
}
after(() => (unmount(), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 10))));
/** Settles until `done` holds (at most 5 s): a row's terminal loads its code before it runs, in its own time. */
const until = async (done: () => boolean, what: string) => {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end; ) await settled();
  assert.ok(done(), `${what} did not happen within 5 s`);
};
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const button = (label: string, within = '') => all<HTMLButtonElement>(`${within} button`).find(each => each.textContent?.trim().startsWith(label))!;
const press = async (label: string, within = '') => (await act(async () => button(label, within).click()), settled());
const title = () => browser.document.querySelector('h1')?.textContent;

test('Welcome: both buttons clear what was remembered; one goes to sign-in from setup, the other on', async () => {
  const env = await open({storage: {'aux.setup.restored.v1': '1'}});
  assert.deepEqual([title(), all('.setup-dots li').length, all('.setup-dots li')[0]!.getAttribute('aria-current')], ['Meet Aux', 6, 'step'], 'Welcome is the first dot');
  assert.equal(browser.document.querySelector('.setup-step__footer')!.hasAttribute('data-centred'), true, 'its two buttons centred');
  await press('Continue without an account');
  assert.deepEqual([env.went, env.stored], [[['/onboarding/import-browser']], {}]);
  const signing = await open({});
  await press('Sign in to sync');
  assert.deepEqual([signing.went, signing.session.getItem('aux.setup.sign-in.v1')], [[['/auth/sign-in']], '1']);
  // Back from sign-in, then on without an account: setup is no longer "signing in", so no Restore step follows.
  const back = await open({session: {'aux.setup.sign-in.v1': '1'}});
  await press('Continue without an account');
  assert.equal(back.session.getItem('aux.setup.sign-in.v1'), null);
});

test('the sign-in field lists the addresses this Mac\'s browsers are signed in to, and says an address is wrong only once it is left', async () => {
  await open({path: '/auth/sign-in'});
  const field = all<HTMLInputElement>('.setup-email input')[0]!;
  const type = async (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => void field.dispatchEvent(new browser.FocusEvent('focusin', {bubbles: true}) as unknown as Event));
  await type('john@w');
  assert.deepEqual(all('.setup-email__option').map(option => option.textContent), ['john@work.example.com']);
  assert.deepEqual(all('.setup-error').map(line => line.textContent), [''], 'no error while typing: the line is kept, empty');
  await act(async () => void field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}) as unknown as Event));
  assert.deepEqual([field.value, all('.setup-email__option').length], ['john@work.example.com', 0], 'Return takes the suggestion');
  await type('nope');
  await act(async () => void field.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event));
  assert.deepEqual(all('.setup-error').map(line => line.textContent), ['Please enter a valid email address'], 'judged once left');
});

test('Welcome resumes at the step that was reached, by its address with or without the trailing slash', async () => {
  const env = await open({storage: {'aux.setup.step.v1': '/onboarding/permissions'}});
  assert.deepEqual(env.went, [['/onboarding/permissions', undefined, 'replace']]);
  const slashed = await open({path: '/onboarding/glance/', storage: {'aux.setup.step.v1': '/onboarding/done/'}});
  assert.deepEqual(slashed.went, [['/onboarding/done', undefined, 'replace']], 'the host capture: #/onboarding/glance/ resumes at Done');
});

test('the entry on a signed-in home that finished setup shows this account\'s chats', async () => {
  const env = await open({path: '/onboarding/splash/', account: {mode: 'cloud', userId: 'u1', onboardingCompletedAt: '2026-11-01'} as never});
  assert.deepEqual([env.calls.filter(([what]) => what === 'in place'), env.left, env.went], [[['in place', 'aux-app.html#/u/4/tasks']], 0, []]);
});

test('Enter presses the way on, but not from a field', async () => {
  const env = await open({path: '/onboarding/permissions'});
  await act(async () => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}) as never));
  assert.deepEqual(env.went, [['/onboarding/ai']]);
  const signIn = await open({path: '/auth/sign-in'});
  await act(async () => void all('input')[0]!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}) as never));
  assert.deepEqual(signIn.went, []);
});

const restoreButtons = () => all<HTMLButtonElement>('.setup-step__footer button').map(each => each.textContent?.replace('↵', '').trim());

test('Restore: the heading follows the restore; waiting offers only "Continue without sync", which turns sync off', async () => {
  const waiting = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}});
  assert.deepEqual([title(), all('.setup-muted').map(line => line.textContent), all('.setup-dots li').length], ['Bringing over your Spaces and chats', ['12 of 40 chats restored'], 10], 'the steps after Welcome, with the recovery key and Restore after signing in from setup');
  assert.deepEqual(restoreButtons(), ['Back', 'Continue without sync'], 'no plain Continue while the chats still come');
  await press('Continue without sync');
  assert.deepEqual([waiting.calls.at(-1), waiting.stored['aux.setup.restored.v1'], waiting.went], [['settings.patch', {accountId: 4, key: 'experimental', patch: {sync: false, syncPreferencesVersion: 1}}], '0', [['/onboarding/import-browser']]]);
  const complete = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: {status: 'complete', hasRemoteData: true}});
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.deepEqual(complete.went, [], 'a restore that was already over when the step opened waits for Continue');
  await press('Continue');
  assert.deepEqual([complete.stored['aux.setup.restored.v1'], title()], ['1', 'Your data is ready']);
  assert.deepEqual(complete.went, [['/onboarding/import-password']], 'restored browser data skips browser import immediately');
});

const CHATS_HERE = {hasRemoteData: true, phases: {chats: {restore: {completed: 315, total: 315}}, spaces: {restore: {completed: 120, total: 400}}}};
test('note 03: with the chats here and Spaces still coming the step says so, shows their progress, and offers Continue with sync left on', async () => {
  const finishing = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: {...CHATS_HERE, status: 'syncing', remaining: ['spaces', 'settings']}});
  const bar = all<HTMLProgressElement>('progress')[0]!;
  assert.deepEqual([title(), all('.setup-muted').map(line => line.textContent), bar.getAttribute('value'), bar.getAttribute('max'), restoreButtons()],
    ['Finishing up', ['Still restoring: Spaces and pins (120 of 400), Settings', '315 of 315 chats restored'], '120', '400', ['Back', 'Continue without sync', 'Continue']]);
  await act(async () => all<HTMLButtonElement>('[data-way-on]')[0]!.click());
  assert.deepEqual([finishing.calls, finishing.stored['aux.setup.restored.v1'], finishing.went], [[], '1', [['/onboarding/import-password']]], 'nothing is switched off, and the restored data skips Import');
});

test('note 03: a restore that ends while the step is shown moves on by itself after a moment; an error never does', async () => {
  const ending = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: [{...CHATS_HERE, status: 'syncing', remaining: ['spaces']}, {status: 'complete', hasRemoteData: true}]});
  assert.equal(title(), 'Finishing up');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 2100))));
  assert.deepEqual([title(), ending.went], ['Your data is ready', []], 'the complete state shows first');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1100))));
  assert.deepEqual([ending.went, ending.stored['aux.setup.restored.v1'], ending.calls], [[['/onboarding/import-password']], '1', []]);
  await press('Continue');
  assert.equal(ending.went.length, 1, 'a press after it left does not leave twice');

  const failing = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: {...CHATS_HERE, status: 'error', error: 'Native organization apply rejected upsertEntry (INBOX_READ_FAILED)', remaining: ['spaces', 'settings']}});
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1200))));
  assert.deepEqual([title(), all('progress').length, all('[role="alert"]')[0]?.textContent, restoreButtons(), failing.went],
    ['Finishing up', 0, 'Sync couldn’t finish. It tries again on its own.Retry', ['Back', 'Continue without sync', 'Continue'], []], 'the step’s words, not the engine’s');
});

test('note 03: a restore the daemon stopped waiting for says what is missing, with Retry (sync.trigger) and both ways on', async () => {
  const stalled = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: {...CHATS_HERE, status: 'needs-attention', remaining: ['spaces', 'settings']}});
  assert.deepEqual([title(), all('progress').length, all('[role="alert"]')[0]?.textContent, all('.setup-muted').map(line => line.textContent), restoreButtons()],
    ['This is taking longer than expected', 0, 'Not restored yet: Spaces and pins (120 of 400), SettingsRetry', ['315 of 315 chats restored'], ['Back', 'Continue without sync', 'Continue']]);
  let finish = () => {};
  const mutate = stalled.daemon.mutate;
  stalled.daemon.mutate = (async (path: string, input: object) => (path === 'sync.trigger' ? new Promise<void>(resolve => (finish = resolve)).then(() => mutate(path, input)) : mutate(path, input))) as typeof mutate;
  await press('Retry');
  assert.deepEqual([title(), all('progress').length, all('[role="alert"]').length], ['Finishing up', 1, 0], 'while its pass runs the restore shows under way again');
  await act(async () => finish());
  await settled();
  assert.deepEqual([stalled.calls, title(), button('Retry').disabled], [[['sync.trigger', {accountId: 4}]], 'This is taking longer than expected', false]);
});

test('Restore: a read the daemon did not answer keeps the step and says so; "Continue without sync" that fails stays on the step (SET-104, SET-105)', async () => {
  await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, unreachableOnce: ['accounts.get']});
  assert.deepEqual([all('[role="alert"]')[0]?.textContent, button('Continue without sync').disabled], ['Background service is not responding. Restart Aux.Retry', false], 'no "the account changed" for a daemon that did not answer');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 2100))));
  assert.deepEqual([title(), all('[role="alert"]').length], ['Bringing over your Spaces and chats', 0], 'and reads again by itself');
  const refused = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, failing: {'settings.patch': 'Sync could not be changed.'}});
  await press('Continue without sync');
  assert.deepEqual([refused.went, refused.stored['aux.setup.restored.v1'], refused.toaster.toasts.get().map(toast => toast.title)], [[], undefined, ['Sync could not be changed.']]);
});

test('Enter presses a step\'s main action only: while a restore waits it does not turn sync off; once the restore is complete it continues', async () => {
  const enter = () => act(async () => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true}) as never));
  const waiting = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}});
  await enter();
  await settled();
  assert.deepEqual([waiting.calls, waiting.went, waiting.stored['aux.setup.restored.v1']], [[], [], undefined], '"Continue without sync" takes a press of its own');
  const complete = await open({path: '/onboarding/restore', session: {'aux.setup.sign-in.v1': '1'}, firstRestore: {status: 'complete', hasRemoteData: true}});
  await enter();
  assert.deepEqual(complete.went, [['/onboarding/import-password']]);
});

test('Restore with no account: no progress, only that the account changed with Retry, and Continue without sync held (setup.md 4)', async () => {
  await open({path: '/onboarding/restore', account: null});
  const continueWithout = all<HTMLButtonElement>('button').find(button => button.textContent === 'Continue without sync')!;
  assert.deepEqual([all('progress').length, all('[role="alert"]')[0]?.textContent, continueWithout.disabled], [0, 'The account changed. Sign in again to restore your data.Retry', true]);
  await open({path: '/onboarding/restore', firstRestore: {status: 'none'}});
  assert.equal(all('[role="alert"]')[0]?.textContent, 'Restore could not start. Sign in again to try again.Retry');
});

test('Import: Arc first, the rest folded into Others; the data step leaves Default search engine unticked and explains the keychain before starting', async () => {
  const env = await open({path: '/onboarding/import-browser'});
  assert.deepEqual(all('.setup-tile').map(tile => tile.textContent), ['Arc', 'Google Chrome', 'Microsoft Edge', '+3Others']);
  assert.deepEqual([all('.setup-tile img').length, all('.setup-tile')[0]!.getAttribute('aria-checked')], [3, 'true'], 'each browser\'s own icon; the first chosen');
  await press('Arc');
  await press('Next');
  const boxes = () => all<HTMLInputElement>('dialog[open] .setup-check input').map(box => box.checked);
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, boxes()], ['What to bring over', [true, true, true, true, true, true, true, false]]);
  await press('Import', 'dialog[open]');
  assert.deepEqual([all('dialog[open] h2').at(-1)?.textContent, env.went], ['macOS will ask about Arc Safe Storage', []]);
  await press('I understand');
  assert.deepEqual([env.went, JSON.parse(env.session.getItem('aux.setup.pending-import.v1')!)], [[['/onboarding/import-browser/progress']], {sourceId: 'arc', sourceName: 'Arc', dataKinds: ['spaces', 'bookmarks', 'history', 'tabs', 'cookies', 'extensions', 'passwords'], destination: 'merge', sourceProfiles: [{id: 'Default', name: 'Default'}]}], 'the importer\'s own profile id; Default search engine left out');
  await open({path: '/onboarding/import-browser', browsers: 'none'});
  assert.deepEqual([all('.setup-tile').map(tile => tile.textContent), all('.setup-tile .setup-tile__letter svg').length], [['Bookmarks file (HTML)'], 1], 'with no browser found, a bookmarks file from anywhere is still offered, drawn as a file');
  await open({path: '/onboarding/import-browser', browsers: 'unavailable'});
  assert.equal(all('.setup-status')[0]!.textContent, 'Browser import is unavailable in this version of Aux.');
});

test('Import: a browser the importer says was already imported cannot be chosen again, and the first one not imported is chosen', async () => {
  await open({path: '/onboarding/import-browser', completedImports: [
    {targetId: 'arc:Default', dataKinds: kindsOf(IMPORT_SOURCES.arc).map(kind => kind.id)},
    {targetId: 'chrome:Default', dataKinds: kindsOf(IMPORT_SOURCES.chrome).map(kind => kind.id)},
  ]});
  const tiles = () => all<HTMLButtonElement>('.setup-tile').map(tile => [tile.textContent, tile.disabled, tile.getAttribute('aria-checked')]);
  assert.deepEqual(tiles().slice(0, 3), [['ArcAlready imported', true, 'false'], ['Google Chrome', false, 'true'], ['Microsoft Edge', false, 'false']], 'Arc\'s one profile is imported; Chrome still has one that is not');
  await press('Next');
  assert.deepEqual(all<HTMLButtonElement>('dialog[open] .setup-choices button').map(row => [row.textContent, row.disabled, row.getAttribute('aria-checked')]), [['PersonalAlready imported', true, 'false'], ['Work', false, 'true']]);
});

test('Import: both of a browser\'s profiles start ticked and default to separate Space groups; toggling updates the default until manually chosen', async () => {
  const env = await open({path: '/onboarding/import-browser'});
  await press('Google Chrome');
  await press('Next');
  const rows = () => all<HTMLButtonElement>('dialog[open] .setup-choices [role="checkbox"]').map(row => [row.textContent, row.getAttribute('aria-checked')]);
  const radios = () => all<HTMLButtonElement>('dialog[open] [role="radio"]').map(radio => [radio.textContent, radio.getAttribute('aria-checked')]);
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, rows()], ['Which profiles to import?', [['Personal', 'true'], ['Work', 'true']]]);
  await press('Personal', 'dialog[open]');
  await press('Work', 'dialog[open]');
  assert.equal(button('Next', 'dialog[open]').disabled, true, 'none ticked: nowhere to go');
  await press('Personal', 'dialog[open]');
  await press('Next', 'dialog[open]');
  assert.deepEqual(radios(), [
    ['Merge into your SpacesSign-ins join the ones you already have.', 'true'],
    ['Keep as its own Space groupIts sign-ins and extensions stay separate.', 'false'],
  ], 'a single profile in fresh onboarding defaults to merge');
  await press('Back', 'dialog[open]');
  await press('Work', 'dialog[open]');
  await press('Next', 'dialog[open]');
  assert.deepEqual(radios(), [
    ['Merge into your SpacesAll imported profiles share the same sign-ins and cookies.', 'false'],
    ['Keep each as its own Space groupIts sign-ins and extensions stay separate.', 'true'],
  ], 'toggling to 2+ profiles automatically defaults to group and tightens the merge subtitle');
  await press('Import', 'dialog[open]');
  await press('I understand');
  assert.deepEqual(
    [JSON.parse(env.session.getItem('aux.setup.pending-import.v1')!).destination, JSON.parse(env.session.getItem('aux.setup.pending-import.v1')!).sourceProfiles],
    ['group', [{id: 'Default', name: 'Personal'}, {id: 'Profile 1', name: 'Work'}]],
  );

  // A manual radio pick sticks even when going back and toggling profiles.
  const manual = await open({path: '/onboarding/import-browser'});
  await press('Google Chrome');
  await press('Next');
  await press('Next', 'dialog[open]');
  await press('Merge into your Spaces', 'dialog[open]');
  await press('Back', 'dialog[open]');
  await press('Work', 'dialog[open]');
  await press('Work', 'dialog[open]');
  await press('Next', 'dialog[open]');
  assert.equal(all<HTMLButtonElement>('dialog[open] [role="radio"]')[0]?.getAttribute('aria-checked'), 'true', 'manual merge selection sticks');
  await press('Import', 'dialog[open]');
  await press('I understand');
  assert.equal(JSON.parse(manual.session.getItem('aux.setup.pending-import.v1')!).destination, 'merge');
});

const TWO = {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history', 'cookies', 'passwords'], destination: 'merge', sourceProfiles: [{id: 'Default', name: 'Personal'}, {id: 'Profile 1', name: 'Work'}]})};

test('Import progress of two profiles: each runs in turn; what stayed behind is said per profile and retried for both; a failure resumes at its profile', async () => {
  const done = await open({path: '/onboarding/import-browser/progress', session: TWO});
  assert.deepEqual([done.calls.filter(([name]) => name === 'startImport').map(([, options]) => (options as {sourceProfileId: string}).sourceProfileId), done.went], [['Default', 'Profile 1'], [['/onboarding/import-password']]]);
  const partial = await open({path: '/onboarding/import-browser/progress', importResult: 'partial', session: TWO});
  assert.deepEqual(all('.setup-muted').map(line => line.textContent), ['Personal: Imported everything except site sign-ins and passwords.', 'Work: Imported everything except site sign-ins and passwords.', 'macOS didn\'t let Aux read this browser\'s sign-ins. Try again and choose Always Allow.', '24 bookmarks past the 200,000 limit stayed behind.']);
  await press('Retry what was skipped');
  assert.deepEqual(partial.calls.filter(([name]) => name === 'startImport').slice(2).map(([, options]) => [(options as {sourceProfileId: string}).sourceProfileId, (options as {dataKinds: string[]}).dataKinds]), [['Default', ['cookies', 'passwords']], ['Profile 1', ['cookies', 'passwords']]]);
  const failed = await open({path: '/onboarding/import-browser/progress', importResult: 'failed', session: TWO});
  assert.deepEqual([all('[role="alert"]')[0]?.textContent, failed.calls.filter(([name]) => name === 'startImport').length], ['Personal (1 of 2) · Aux couldn\'t read everything from this browser. Quit it and try again.', 1], 'the run stops at the failed profile');
  await press('Try again');
  assert.deepEqual(failed.calls.filter(([name]) => name === 'startImport').map(([, options]) => (options as {sourceProfileId: string}).sourceProfileId), ['Default', 'Default'], 'it resumes at Personal, which failed');
});

const PENDING = {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'arc', sourceName: 'Arc', dataKinds: ['history', 'cookies', 'passwords'], destination: 'merge', sourceProfiles: [{id: 'Default', name: 'Default'}]})};

test('Import progress: a partial import says what stayed behind and why, and can retry only that; success moves on by itself', async () => {
  const partial = await open({path: '/onboarding/import-browser/progress', importResult: 'partial', session: PENDING});
  assert.deepEqual([title(), all('.setup-muted').map(line => line.textContent)], ['Importing from Arc', ['Imported everything except site sign-ins and passwords.', 'macOS didn\'t let Aux read this browser\'s sign-ins. Try again and choose Always Allow.', '12 bookmarks past the 200,000 limit stayed behind.']]);
  await press('Retry what was skipped');
  const options = {sourceId: 'arc', sourceProfileId: 'Default', destination: 'merge'};
  assert.deepEqual(partial.calls.filter(([name]) => name === 'startImport'), [['startImport', {...options, dataKinds: ['history', 'cookies', 'passwords']}], ['startImport', {...options, dataKinds: ['cookies', 'passwords']}]], 'the kinds by the importer\'s names, which its checks pass');
  const done = await open({path: '/onboarding/import-browser/progress', session: PENDING});
  assert.deepEqual(done.went, [['/onboarding/import-password']]);
  const nothing = await open({path: '/onboarding/import-browser/progress'});
  assert.deepEqual(nothing.went, [['/onboarding/import-browser', undefined, 'replace']]);
});

test('Import progress: under way it shows the share the browser reports and can be cancelled; a failure says why in the browser\'s words and offers another try', async () => {
  const running = await open({path: '/onboarding/import-browser/progress', importResult: 'running', session: PENDING});
  assert.deepEqual([all('progress')[0]!.getAttribute('value'), all('.setup-muted')[0]!.textContent, running.went], ['0.1', 'Getting your browser data ready…', []]);
  await press('Cancel');
  assert.deepEqual(running.calls.at(-1), ['cancelImport', 'job1']);
  const failed = await open({path: '/onboarding/import-browser/progress', importResult: 'failed', session: PENDING});
  assert.deepEqual([all('[role="alert"]')[0]?.textContent, all('progress').length, failed.went], ['Aux couldn\'t read everything from this browser. Quit it and try again.', 0, []]);
  await press('Try again');
  assert.equal(failed.calls.filter(([name]) => name === 'startImport').length, 2);
  await press('Back');
  assert.deepEqual(failed.went, [['/onboarding/import-browser', undefined, 'replace']]);
});

test('Import from Safari: no macOS explainer, and its export file reaches the importer as bytes; with the file gone the progress page returns to the tiles', async () => {
  const env = await open({path: '/onboarding/import-browser'});
  await press('+3');
  await press('Safari', 'dialog[open]');
  await press('Next', 'dialog[open]');
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, all('dialog[open] .setup-check').map(box => box.textContent), button('Import', 'dialog[open]').disabled], ['Export your Safari data first', ['Bookmarks', 'History', 'Passwords'], true], 'the kinds Safari\'s export brings; Import waits for the file');
  const field = all<HTMLInputElement>('dialog[open] input[type="file"]')[0]!;
  Object.defineProperty(field, 'files', {value: [new browser.File([new Uint8Array([80, 75, 3, 4])], 'export.zip')], configurable: true});
  await act(async () => void field.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
  await press('Import', 'dialog[open]');
  const pending = env.session.getItem('aux.setup.pending-import.v1')!;
  assert.deepEqual([env.went, JSON.parse(pending)], [[['/onboarding/import-browser/progress']], {sourceId: 'safari', sourceName: 'Safari', dataKinds: ['bookmarks', 'history', 'passwords'], destination: 'merge', fileName: 'export.zip'}], 'straight to the import, only the file\'s name in the session\'s store');
  const progress = await open({path: '/onboarding/import-browser/progress', session: {'aux.setup.pending-import.v1': pending}});
  const sent = progress.calls.find(([name]) => name === 'startImport')![1] as {safariArchive: {fileName: string; data: ArrayBuffer}};
  assert.deepEqual([sent.safariArchive.fileName, [...new Uint8Array(sent.safariArchive.data)], progress.went], ['export.zip', [80, 75, 3, 4], [['/onboarding/import-password']]]);
  const reloaded = await open({path: '/onboarding/import-browser/progress', session: {'aux.setup.pending-import.v1': pending}});
  assert.deepEqual([reloaded.calls, reloaded.went], [[], [['/onboarding/import-browser', undefined, 'replace']]]);
});

test('Import from Safari with its bookmarks HTML: the kinds a ZIP brings are off with a line saying how to bring them, and the file goes as a bookmarks file', async () => {
  const env = await open({path: '/onboarding/import-browser'});
  await press('+3');
  await press('Safari', 'dialog[open]');
  await press('Next', 'dialog[open]');
  const field = all<HTMLInputElement>('dialog[open] input[type="file"]')[0]!;
  assert.equal(field.accept, '.html,.htm,.zip');
  Object.defineProperty(field, 'files', {value: [new browser.File([new TextEncoder().encode('<!DOCTYPE NETSCAPE-Bookmark-file-1>')], 'Safari Bookmarks.html')], configurable: true});
  await act(async () => void field.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  await settled();
  const boxes = () => all<HTMLInputElement>('dialog[open] .setup-check input').map(box => [box.checked, box.disabled]);
  assert.deepEqual([boxes(), all('dialog[open] .settings-file-name').map(name => name.textContent), all('dialog[open] .setup-file small').map(note => note.textContent)], [[[true, false], [false, true], [false, true]], ['Safari Bookmarks.html'], ['A bookmarks file brings bookmarks only. For history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.']]);
  await press('Import', 'dialog[open]');
  const pending = env.session.getItem('aux.setup.pending-import.v1')!;
  assert.deepEqual(JSON.parse(pending), {sourceId: 'safari', sourceName: 'Safari', dataKinds: ['bookmarks'], destination: 'merge', fileName: 'Safari Bookmarks.html'});
  const progress = await open({path: '/onboarding/import-browser/progress', session: {'aux.setup.pending-import.v1': pending}});
  const sent = progress.calls.find(([name]) => name === 'startImport')![1] as {bookmarksFile?: {fileName: string}; safariArchive?: unknown};
  assert.deepEqual([sent.bookmarksFile?.fileName, 'safariArchive' in sent, progress.went], ['Safari Bookmarks.html', false, [['/onboarding/import-password']]]);
});

test('Import from Safari with its bookmarks readable: no file needed, its bookmarks alone come over, and the reload keeps the import', async () => {
  const env = await open({path: '/onboarding/import-browser', safariReadsBookmarks: true});
  await press('+3');
  await press('Safari', 'dialog[open]');
  await press('Next', 'dialog[open]');
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, button('Import', 'dialog[open]').disabled, all('dialog[open] .settings-file-name').map(name => name.textContent)], ['What to bring over', false, ['No file chosen']]);
  await press('Import', 'dialog[open]');
  const pending = env.session.getItem('aux.setup.pending-import.v1')!;
  assert.deepEqual(JSON.parse(pending), {sourceId: 'safari', sourceName: 'Safari', dataKinds: ['bookmarks'], destination: 'merge'});
  const progress = await open({path: '/onboarding/import-browser/progress', safariReadsBookmarks: true, session: {'aux.setup.pending-import.v1': pending}});
  assert.deepEqual([progress.calls.find(([name]) => name === 'startImport')![1], progress.went], [{sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge'}, [['/onboarding/import-password']]]);
});

test('cancelling the Safari file picker keeps the import dialog open, and Escape dismisses the dialog itself', async () => {
  await open({path: '/onboarding/import-browser'});
  await press('+3');
  await press('Safari', 'dialog[open]');
  await press('Next', 'dialog[open]');
  const dialog = all('dialog[open]')[0]!;
  const chooser = dialog.querySelector('input[type="file"]')!;
  await act(async () => void chooser.dispatchEvent(new browser.Event('cancel', {bubbles: true}) as unknown as Event));
  assert.ok(all('dialog[open]')[0] === dialog, 'the Safari import dialog stays open');

  const escape = new browser.Event('cancel', {cancelable: true});
  await act(async () => void dialog.dispatchEvent(escape as unknown as Event));
  assert.equal(escape.defaultPrevented, true);
  assert.equal(all('dialog[open]').length, 0);
});

test('Connect a model: the ready agents, your own key, ChatGPT and Claude when not ready, then the others installed here; the rest under More options; Connect makes the chosen agent the default', async () => {
  const env = await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', name: 'Claude Code', state: 'ready', version: '2.1.311', authVerified: true}, 'openai-codex': {providerId: 'openai-codex', state: 'not-installed'}, 'cursor-cli': {providerId: 'cursor-cli', name: 'Cursor', state: 'signed-out'}, 'grok-cli': {providerId: 'grok-cli', state: 'not-installed'}}});
  const rows = () => all<HTMLButtonElement>('.setup-model').map(row => [row.textContent?.trim(), row.getAttribute('aria-checked')]);
  assert.deepEqual(rows(), [
    ['ClaudeConnected · 2.1.311', 'true'],
    ['Use your own API keyAPI keys from Google, OpenRouter, Vercel, and more', 'false'],
    ['ChatGPTNot installedbrew install --cask codexInstall', null],
    ['CursorInstalled, signed outagent loginSign in', null],
  ], 'a ready agent is ticked; one not connected shows where it stands, the command its action runs, and that action');
  await press('Show more options');
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, all('dialog[open] .setup-option').map(option => option.textContent)], ['More options', ['Ollama', 'LM Studio', 'Grok Build', 'Use your own API key']]);
  await press('Grok Build', 'dialog[open]');
  assert.deepEqual([all('dialog[open]').length, rows().at(-1)?.[0]], [0, 'Grok BuildNot installedCheck again'], 'an agent chosen in More options joins the list to set up');
  await press('Connect');
  await settled();
  assert.deepEqual([env.calls, env.went], [[['models.providerCliTurnOn', {accountId: 4, providerId: 'claude-code'}], ['settings.set', {accountId: 4, key: 'defaultModel', value: {provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'medium', fastMode: false}}]], [['/onboarding/bring-work']]]);
  await open({path: '/onboarding/ai', agents: Object.fromEntries([['local-agent-cli', 'Custom agents'], ['grok-cli', 'Grok'], ['openai-codex', 'Codex'], ['muse-cli', 'Muse'], ['claude-code', 'Claude Code'], ['opencode-cli', 'OpenCode'], ['droid-cli', 'Droid']].map(([providerId, label]) => [providerId, {providerId, label, state: 'ready'}]))});
  assert.deepEqual(rows().filter(([, checked]) => checked).map(([text]) => text?.replace(/Connected( · .*)?$/, '')).slice(0, 7), ['Claude', 'ChatGPT', 'Grok Build', 'OpenCode CLI', 'Muse Code', 'Droid', 'Custom agents'], 'the catalogue\'s order and full names (the host capture)');
  assert.equal(rows()[0]![1], 'true', 'Claude, the first ready, chosen');
});

test('Connect a model takes several choices and uses exactly those: ticked agents on, the other ready ones off, the first ticked the default', async () => {
  const ready = (providerId: string) => ({providerId, state: 'ready'});
  const env = await open({path: '/onboarding/ai', agents: {'claude-code': ready('claude-code'), 'openai-codex': ready('openai-codex'), 'grok-cli': ready('grok-cli')}});
  await act(async () => all<HTMLButtonElement>('.setup-model').find(row => row.textContent?.startsWith('ChatGPT'))!.click());
  assert.deepEqual(all('.setup-model').map(row => row.getAttribute('aria-checked')).slice(0, 3), ['true', 'true', 'false'], 'Claude and ChatGPT ticked');
  await press('Connect');
  await settled();
  assert.deepEqual(env.calls, [
    ['models.providerCliTurnOn', {accountId: 4, providerId: 'claude-code'}],
    ['models.providerCliTurnOn', {accountId: 4, providerId: 'openai-codex'}],
    ['models.providerCliTurnOff', {accountId: 4, providerId: 'grok-cli'}],
    ['settings.set', {accountId: 4, key: 'defaultModel', value: {provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'medium', fastMode: false}}],
  ]);
  // Enter on a ticked row connects, as Connect does (Space ticks).
  const entered = await open({path: '/onboarding/ai', agents: {'claude-code': ready('claude-code')}});
  await act(async () => void all<HTMLButtonElement>('.setup-model')[0]!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}) as unknown as Event));
  await settled();
  assert.deepEqual(entered.calls[0], ['models.providerCliTurnOn', {accountId: 4, providerId: 'claude-code'}]);
  assert.equal(all('.setup-model')[0]!.getAttribute('aria-checked'), 'true', 'Enter connected; it did not untick the row');
  // With the API key ticked too, nothing changes until a key is saved: cancelling its providers leaves every agent as it was.
  const keyed = await open({path: '/onboarding/ai', agents: {'claude-code': ready('claude-code'), 'grok-cli': ready('grok-cli')}});
  await act(async () => all<HTMLButtonElement>('.setup-model').find(row => row.textContent?.startsWith('Use your own API key'))!.click());
  await press('Connect');
  assert.equal(all('dialog[open] h2')[0]?.textContent, 'Use your own API key');
  await press('Cancel', 'dialog[open]');
  assert.deepEqual(keyed.calls, [], 'a cancelled key dialog turned nothing on or off');
  // Nothing ticked: nothing to connect.
  await open({path: '/onboarding/ai', agents: {'claude-code': ready('claude-code')}});
  await act(async () => all<HTMLButtonElement>('.setup-model')[0]!.click());
  assert.equal(button('Connect').disabled, true);
});
test('Connect a model waits for a daemon that is not up yet: the rows stay as placeholders and the agents come when it answers (SET-7)', async () => {
  await open({path: '/onboarding/ai', unreachableOnce: ['models.providerCliStatus']});
  assert.deepEqual([all('.setup-model').length, button('Connect').disabled], [0, true], 'no list without local agents while it waits');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 2_100))));
  assert.deepEqual([all('.setup-model')[0]?.textContent?.startsWith('Claude'), button('Connect').disabled], [true, false]);
});

test('Connect a model: with your own key chosen, Connect lists the API providers; a saved key becomes the default and goes on', async () => {
  const env = await open({path: '/onboarding/ai', agents: {}});
  assert.equal(all('.setup-model')[0]!.getAttribute('aria-checked'), 'true', 'with no agent ready, the key is the choice');
  await press('Connect');
  await settled();
  assert.equal(all('dialog[open] h2')[0]?.textContent, 'Use your own API key');
  await act(async () => all<HTMLButtonElement>('dialog[open] .setup-option').find(option => option.textContent === 'OpenAI')!.click());
  const key = all<HTMLInputElement>('dialog[open] input[type="password"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(key, 'sk-test');
    key.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Submit');
  await settled();
  assert.deepEqual([env.calls.map(([name]) => name), env.went], [['models.setCredential', 'settings.set'], [['/onboarding/bring-work']]]);
});

test('unavailable agents stay in setup with an explicit recheck and Skip; a failed default write never claims success', async () => {
  const missing = await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'error'}}});
  await act(async () => all<HTMLButtonElement>('.setup-cli').find(row => row.textContent?.startsWith('Claude'))!.querySelector('button')!.click());
  await settled();
  assert.deepEqual([missing.calls, missing.went], [[['models.providerCliCheck', {accountId: 4, providerId: 'claude-code'}]], []]);
  await press('Skip');
  assert.deepEqual(missing.went, [['/onboarding/bring-work']]);
  const failed = await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'ready'}}, failing: {'settings.set': 'Offline'}});
  await press('Connect');
  assert.deepEqual(failed.went, []);
  assert.match(all('dialog[open]')[0]!.textContent ?? '', /Failed to set the default model/);
});
test('an agent not connected installs and signs in in its own terminal, is checked while that runs, and is ticked once connected', async () => {
  const env = await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'not-installed'}}, cliRuns: {'claude-code': {output: 'Installed.\n', exitCode: 0, after: {state: 'signed-out'}}}});
  const claude = () => all<HTMLElement>('.setup-model').find(option => option.textContent?.startsWith('Claude'))!;
  assert.match(claude().textContent ?? '', /brew install --cask claude-code/, 'the exact command shows before it runs');
  await press('Install', '.setup-cli');
  await until(() => /Installed, signed out/.test(claude().textContent ?? ''), 'the install running and the row checked again');
  const [run] = env.calls.filter(([name]) => name === 'code.terminalRun') as [string, {accountId: number; sessionId: string; slot: string; command: string}][];
  assert.deepEqual([run?.[1].sessionId, run?.[1].command, /^[\da-f-]{36}$/.test(run?.[1].slot ?? '')], ['~', 'brew install --cask claude-code', true], 'the account\'s own terminal, in a slot of its own');
  assert.ok(env.calls.some(([name, input]) => name === 'models.providerCliCheck' && (input as {providerId: string}).providerId === 'claude-code'));
  assert.match(claude().textContent ?? '', /Installed, signed outclaude auth loginSign in/, 'installed: the next step is signing in');
  assert.ok(env.calls.some(([name, input]) => name === 'code.terminalClose' && (input as {slot: string}).slot === run?.[1].slot), 'the install\'s terminal closed');
  // An install that exits with an error keeps its terminal, says so, and offers Retry.
  await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'not-installed'}}, cliRuns: {'claude-code': {output: 'Error: Download failed\n', exitCode: 1}}});
  await press('Install', '.setup-cli');
  await settled();
  assert.deepEqual([/Install didn’t finishbrew install --cask claude-codeRetry/.test(claude().textContent ?? ''), !!claude().querySelector('.setup-cli__terminal')], [true, true], claude().textContent ?? '');
  // Failing to start says why in the row and offers Retry.
  const refused = await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'signed-out'}}, failing: {'code.terminalRun': 'Aux’s background service isn’t answering.'}});
  await press('Sign in', '.setup-cli');
  assert.match(claude().textContent ?? '', /Aux’s background service isn’t answering\.claude auth loginRetry/);
  assert.deepEqual(refused.went, []);
  // A sign-in that connects ticks the row.
  await open({path: '/onboarding/ai', agents: {'claude-code': {providerId: 'claude-code', state: 'signed-out'}}});
  await press('Sign in', '.setup-cli');
  await settled();
  assert.deepEqual([claude().getAttribute('aria-checked'), claude().textContent], ['true', 'ClaudeConnected · 2.1.311']);
});

test('an unconfirmed saved key stays in setup until its provider is rechecked or the person explicitly continues', async () => {
  for (const choice of ['Try again', 'Continue']) {
    const env = await open({path: '/onboarding/ai', agents: {}});
    const query = env.daemon.query, mutate = env.daemon.mutate;
    let verified = false;
    env.daemon.query = async (path, input) => {
      const result = await query(path, input);
      return path === 'models.listSettingsInventory'
        ? {...result as object, connectedProviders: [{providerId: 'openai', verification: verified ? 'verified' : 'unconfirmed'}]}
        : result;
    };
    env.daemon.mutate = async (path, input) => {
      if (path === 'models.refreshProvider') verified = true;
      return mutate(path, input);
    };
    await press('Connect');
    await press('OpenAI', 'dialog[open]');
    await act(async () => {
      const key = all<HTMLInputElement>('dialog[open] input[type="password"]')[0]!;
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(key, 'synthetic-key');
      key.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await press('Submit');
    assert.deepEqual(env.went, []);
    assert.match(all('dialog[open]')[0]!.textContent ?? '', /connection unverified/);
    await press(choice, 'dialog[open]');
    assert.equal(verified, choice === 'Try again');
    assert.deepEqual(env.went, [['/onboarding/bring-work']]);
    assert.equal(env.calls.filter(([name]) => name === 'models.setCredential').length, 1);
  }
});
test('a new gateway connection asks for a model before finishing setup', async () => {
  const env = await open({path: '/onboarding/ai', agents: {}});
  const model = {id: 'meta/muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor', provider: 'vercel-ai-gateway', availableThinkingLevels: ['medium']};
  let selected = false;
  const query = env.daemon.query, mutate = env.daemon.mutate;
  env.daemon.query = async (path, input) => {
    if (path === 'models.listSettingsInventory') return {availableModels: selected ? [model] : []};
    if (path === 'models.listAiGatewayModelIds') return selected ? [model.id] : [];
    if (path === 'models.searchAiGatewayModels') return [model];
    return query(path, input);
  };
  env.daemon.mutate = async (path, input) => {
    if (path === 'models.setAiGatewayModelIds') selected = true;
    return mutate(path, input);
  };
  await press('Connect');
  await act(async () => all<HTMLButtonElement>('dialog[open] .setup-option').find(option => option.textContent === 'Vercel AI Gateway')!.click());
  await act(async () => {
    const key = all<HTMLInputElement>('dialog[open] input[type="password"]')[0]!;
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(key, 'test-gateway-key');
    key.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Submit');
  assert.deepEqual([all('dialog[open] h2')[0]?.textContent, env.went], ['AI Gateway models', []]);
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 300))));
  await press(model.name, 'dialog[open]');
  assert.deepEqual(env.calls.slice(-2), [
    ['models.setAiGatewayModelIds', {accountId: 4, providerId: model.provider, modelIds: [model.id]}],
    ['settings.set', {accountId: 4, key: 'defaultModel', value: {provider: model.provider, modelId: model.id, thinkingLevel: 'medium', fastMode: false}}],
  ]);
  assert.deepEqual(env.went, [['/onboarding/bring-work']]);
});

test('Make it yours has no name to set, the agent being Aux; Permissions asks macOS for one permission at a time', async () => {
  await open({path: '/onboarding/make-it-yours'});
  assert.deepEqual(all('#setup-agent-name'), []);
  const permissions = await open({path: '/onboarding/permissions'});
  assert.deepEqual(all('.setup-permissions li').map(row => row.textContent), ['AccessibilityLets your agent read and control Mac appsAllow', 'Screen RecordingLets your agent see the window it works inAllowed', 'NotificationsTells you when a chat finishes or needs youAllow']);
  await act(async () => all<HTMLButtonElement>('button[aria-label="Allow Accessibility"]')[0]!.click());
  await settled();
  assert.deepEqual([permissions.calls.find(([path]) => path === 'chats.macAllow'), all('.setup-permissions li')[0]!.textContent?.endsWith('Allowed')], [['chats.macAllow', {accountId: 4, permission: 'accessibility', setup: true}], true]);
});

test('Permissions: a notification prompt left unanswered holds only its own row, and a failed read keeps the rows it had', async () => {
  const reads: number[] = [];
  await open({path: '/onboarding/permissions', onEnv: env => {
    const {query} = env.daemon;
    env.daemon.query = (path, ...rest) => path === 'chats.macAccess' && reads.push(reads.length) === 2 ? Promise.reject(new Error('The helper did not answer.')) : query(path, ...rest);
    Object.assign(env.prefs!, {requestSystemNotifications: () => new Promise(() => {})});
  }});
  await act(async () => all<HTMLButtonElement>('button[aria-label="Allow Notifications"]')[0]!.click());
  await until(() => reads.length > 1, 'the second read');
  await settled();
  assert.deepEqual([all('.setup-permissions li').length, all('.setup-status').length], [3, 0]);
  assert.deepEqual(['Accessibility', 'Notifications'].map(name => all<HTMLButtonElement>(`button[aria-label="Allow ${name}"]`)[0]!.disabled), [false, true]);
});

test('Support is optional: each contribution opens its checkout and Skip for now goes to Done', async () => {
  const env = await open({path: '/onboarding/support'});
  assert.equal(title(), 'Support Aux');
  assert.equal(all('.setup-dots li[aria-current="step"]')[0], all('.setup-dots li').at(-1));
  await press('Give once');
  await press('Give monthly');
  assert.deepEqual([env.calls, env.went, env.left], [[['open', 'https://withaux.com/support-aux/checkout/once'], ['open', 'https://withaux.com/support-aux/checkout/monthly']], [], 0]);
  await press('Back');
  await press('Skip for now');
  assert.deepEqual(env.went, [['/onboarding/bring-work', undefined], ['/onboarding/done']]);
  assert.equal(env.stored['aux.setup.step.v1'], '/onboarding/support');
});

test('Support from a signed-in Mac sends the account\'s checkout reference, so the contribution is its own whatever email pays', async t => {
  const asked: [string, string | null][] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => (asked.push([url, new Headers(init.headers).get('authorization')]), Response.json({ref: 'r3f_Account-1'}))) as typeof fetch;
  t.after(() => void (globalThis.fetch = realFetch));
  const env = await open({path: '/onboarding/support', accessToken: 'session-1'});
  // The reference is asked for through the service channel, which loads with its first call.
  while (!asked.length) await settled();
  await settled();
  await press('Give once');
  await press('Give monthly');
  assert.deepEqual(asked, [['https://api.withaux.com/api/v1/supporter/ref', 'Bearer session-1']]);
  assert.deepEqual(env.calls, [['open', 'https://withaux.com/support-aux/checkout/once?ref=r3f_Account-1'], ['open', 'https://withaux.com/support-aux/checkout/monthly?ref=r3f_Account-1']]);
  // A reference the service should never send is not passed on.
  let answered = 0;
  globalThis.fetch = (async () => (answered++, Response.json({ref: 'not a ref'}))) as typeof fetch;
  const odd = await open({path: '/onboarding/support', accessToken: 'session-1'});
  while (!answered) await settled();
  await settled();
  await press('Give once');
  assert.deepEqual(odd.calls, [['open', 'https://withaux.com/support-aux/checkout/once']]);
});

test('Done: defaults and rows, no dots or Back; it applies only the ticked options, completes setup once, and leaves', async () => {
  const env = await open({path: '/onboarding/done', storage: {'aux.setup.step.v1': '/onboarding/done'}, session: {'aux.setup.sign-in.v1': '1'}});
  assert.deepEqual(all<HTMLInputElement>('.setup-done__option input').map(input => input.checked).slice(0, 2), [true, false]);
  assert.deepEqual([all('.setup-dots li').length, button('Back')], [0, undefined]);
  assert.deepEqual(all('.setup-done .setup-row').map(row => row.textContent?.trim().split('Theme')[0]?.split('Let')[0]), ['Customize appearance', 'Set up Aux CLI']);
  await press('Get started');
  await settled();
  assert.deepEqual([env.calls.map(([name]) => name), env.stored, env.session.getItem('aux.setup.sign-in.v1'), env.left], [['setAsDefaultBrowser', 'accounts.auth.completeOnboarding', 'setOnboardingCompleted'], {'aux.onboarding.completed.v1': '1'}, null, 1]);
});

test('Done: Customize appearance offers the Mini popup and its shortcut, as Settings › Mini popup has them, one keycap per key', async () => {
  await open({path: '/onboarding/done'});
  await press('Customize appearance');
  assert.deepEqual([all<HTMLInputElement>('dialog[open] [aria-label="Enable Mini popup"]')[0]?.checked, all<HTMLInputElement>('dialog[open] [aria-label="Mini popup shortcut"]')[0]?.value, all('dialog[open] .settings-keys .kit-keycap').map(cap => cap.textContent)], [true, 'Option Space', ['⌥', 'Space']]);
});

test('Done: Customize appearance keeps a theme it sets where New Tab’s first frame and the other pages read it (SET-8)', async () => {
  const env = await open({path: '/onboarding/done'});
  await press('Customize appearance');
  const theme = all<HTMLSelectElement>('dialog[open] select[aria-label="Theme"]')[0]!;
  await act(async () => ((theme.value = [...theme.options].find(option => option.textContent === 'Dark')!.value), theme.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event)));
  await press('Apply', 'dialog[open]');
  assert.deepEqual([env.calls.find(([name]) => name === 'setBrowserColorScheme'), env.stored.theme, env.extensionStored['aux.browserColorScheme.v2']], [['setBrowserColorScheme', 'dark'], 'dark', 'dark']);
});

test('Done: a daemon that cannot say whose account this is does not lock Get started; setup still finishes and leaves', async () => {
  const env = await open({path: '/onboarding/done'});
  env.daemon.binding = async () => Promise.reject(new Error('The daemon is not ready.'));
  await press('Get started');
  await settled();
  assert.deepEqual([env.left, env.stored['aux.onboarding.completed.v1'], env.calls.map(([name]) => name)], [1, '1', ['setAsDefaultBrowser', 'setOnboardingCompleted']]);
});

test('Done with no model connected says where one is added', async () => {
  const subtitle = () => all('.setup-step__header p')[0]?.textContent;
  await open({path: '/onboarding/done', models: 'none'});
  assert.deepEqual([title(), subtitle()], ['You’re all set', 'Connect a model anytime in Settings › Models.']);
  await open({path: '/onboarding/done'});
  assert.equal(subtitle(), 'Ask Aux from the sidebar or a new tab, whenever you need a hand.');
});

test('Sign in: a send that fails says why and leaves Continue ready for another try', async () => {
  const signIn = await open({path: '/auth/sign-in', failing: {'accounts.auth.startEmailAuth': 'Could not reach Aux.'}});
  const email = all<HTMLInputElement>('input[type="email"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(email, 'person@example.com');
    email.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Continue');
  assert.deepEqual([all('.setup-error')[0]?.textContent, button('Continue').disabled, signIn.went], ['Could not reach Aux.', false, []]);
  await press('Continue');
  assert.equal(signIn.calls.filter(([name]) => name === 'accounts.auth.startEmailAuth').length, 2);
});

test('Sign in: Continue needs an email and carries the attempt to the code page; Verify needs the code and the consent box', async () => {
  const signIn = await open({path: '/auth/sign-in'});
  assert.equal(button('Continue').disabled, true);
  const email = all<HTMLInputElement>('input[type="email"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(email, 'person@example.com');
    email.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Continue');
  const [to, query] = signIn.went[0] as [string, Record<string, string>];
  assert.deepEqual([to, query.email, query.signInAttemptId, query.accountId], ['/auth/sign-in/verify', 'person@example.com', 'att1', '4']);

  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '4', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1'}, session: {'aux.setup.sign-in.v1': '1'}});
  assert.deepEqual([title(), button('Verify').disabled], ['Verify your email', true]);
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.deepEqual([button('Verify').disabled, all('.setup-consent').length], [false, 0], 'signing in to an account that already agreed asks only for the code');
  await press('Verify');
  assert.deepEqual([verify.calls.at(-1), verify.went.at(-1)], [['accounts.auth.verifyEmailCode', {accountId: 4, email: 'person@example.com', code: '123456', signInAttemptId: 'att1'}], ['/onboarding/recovery-key', undefined, 'replace']]);
});

test('the code page: a terms change shows the box unticked and says why; creating an account asks for it first', async () => {
  await open({path: '/auth/sign-in/verify', query: {accountId: '4', email: 'p@e.com', startedAt: '1', signInAttemptId: 'att1'}, failing: {'accounts.auth.verifyEmailCode': 'The terms changed.', 'accounts.auth.verifyEmailCode:code': 'TERMS_CHANGED'}});
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Verify');
  assert.deepEqual([all('.setup-error')[0]?.textContent, all<HTMLInputElement>('.setup-consent input')[0]!.checked, button('Verify').disabled], ['The terms changed.', false, true]);
  // Creating an account: the box is there from the start and Verify waits for it.
  const signUp = await open({path: '/auth/sign-up/verify-email', query: {accountId: '4', email: 'new@e.com', startedAt: '1', signInAttemptId: 'att2'}});
  const typed = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(typed, '123456');
    typed.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.equal(button('Verify').disabled, true, 'six characters are not enough without consent');
  await act(async () => all<HTMLInputElement>('.setup-consent input')[0]!.click());
  await press('Verify');
  assert.deepEqual(signUp.calls.at(-1), ['accounts.auth.verifyEmailCode', {accountId: 4, email: 'new@e.com', code: '123456', signInAttemptId: 'att2', consent: {termsVersion: '2026-12-02', ageConfirmed: true}}]);
});

test('Sign in with a bindable profile: the account for the email is resolved, the profile goes with each call, and the code binds it', async () => {
  const context = {profileId: 'P1', isRegularProfile: true, bindingVersion: 3};
  const signIn = await open({path: '/auth/sign-in', profileContext: context});
  const email = all<HTMLInputElement>('input[type="email"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(email, 'person@example.com');
    email.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Continue');
  assert.deepEqual(signIn.calls.filter(([name]) => String(name).startsWith('accounts.auth')), [
    ['accounts.auth.prepareSignIn', {email: 'person@example.com', profileContext: context}],
    ['accounts.auth.startEmailAuth', {accountId: 7, email: 'person@example.com', profileContext: context}],
  ]);
  const [, query] = signIn.went[0] as [string, Record<string, string>];
  const verify = await open({path: '/auth/sign-in/verify', query, profileContext: context});
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Verify');
  assert.deepEqual([verify.calls.at(-1), verify.went.at(-1)], [['bind', 7], ['/onboarding/glance', undefined, 'replace']]);
});

test('verification continues when Chromium already bound the signed-in account without setProfileAccount', async () => {
  const context = {profileId: 'P1', profilePath: '/Aux/Default', isRegularProfile: true, isOffTheRecord: false};
  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '7', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1', profileContext: JSON.stringify(context)}, profileContext: context});
  delete verify.profile!.bind;
  verify.profile!.context = async () => ({...context, boundAccountId: 7, boundUserId: 'U7', hasAccountSession: true, accountAuthPaused: false});
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Verify');
  assert.deepEqual(verify.went.at(-1), ['/onboarding/glance', undefined, 'replace']);
  assert.equal(all('.setup-error').length, 0);
});

const typeCodeAndAgree = async () => {
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
};

test('a code the daemon accepted is never sent again: when the browser has not connected the profile, the way on finishes the sign-in', async () => {
  const context = {profileId: 'P1', profilePath: '/Aux/Default', isRegularProfile: true, isOffTheRecord: false};
  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '7', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1', profileContext: JSON.stringify(context)}, profileContext: context});
  delete verify.profile!.bind;
  let reads = 0;
  verify.profile!.context = async () => (++reads > 2 ? {...context, profilePath: '/Aux/Other'} : context);
  await typeCodeAndAgree();
  await press('Verify');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 300))));
  assert.deepEqual([title(), all('[role="alert"]')[0]?.textContent, all('.setup-code').length, button('Resend code'), button('Try again').disabled],
    ['Aux couldn’t finish signing in', 'Profile account changed during sign-in.', 0, undefined, false], 'a spent code shows a notice, not used boxes: nothing to mark wrong or resend');
  verify.profile!.context = async () => ({...context, boundAccountId: 7, boundUserId: 'U7', hasAccountSession: true, accountAuthPaused: false});
  await press('Try again');
  assert.deepEqual([verify.calls.filter(([name]) => name === 'accounts.auth.verifyEmailCode').length, verify.went.at(-1), all('[role="alert"]').length], [1, ['/onboarding/glance', undefined, 'replace'], 0]);
});

test('an attempt the daemon no longer holds: the code is cleared, not marked wrong, and the one way on sends a new code in place', async () => {
  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '4', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1'}});
  const answer = verify.daemon.mutate;
  verify.daemon.mutate = async (path, input) => {
    if (path === 'accounts.auth.verifyEmailCode') throw Object.assign(new Error('Sign-in attempt expired or the account changed. Start again.'), {code: 'CONFLICT'});
    return answer(path, input);
  };
  await typeCodeAndAgree();
  await press('Verify');
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  assert.deepEqual([all('.setup-error')[0]?.textContent, code.value, code.disabled, all('.setup-slots')[0]!.getAttribute('data-invalid'), button('Resend code'), button('Send a new code').disabled, button('Verify').disabled],
    ['This code can’t be used any more. Send a new one to continue.', '', true, 'false', undefined, false, true]);
  await press('Send a new code');
  const [to, query] = verify.went.at(-1) as [string, Record<string, string>];
  assert.deepEqual([verify.calls.at(-1), to, query.signInAttemptId, all('.setup-error').length, all<HTMLInputElement>('.setup-code')[0]!.disabled, button('Resend code') !== undefined],
    [['accounts.auth.startEmailAuth', {accountId: 4, email: 'person@example.com', intent: 'resend'}], '/auth/sign-in/verify', 'att1', 0, false, true]);
});

test('sign-in from onboarding restores data without requiring a browser window for the setup window', async () => {
  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '7', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1'}, session: {'aux.setup.sign-in.v1': '1'}});
  verify.isPopupWindow = async () => { throw new Error('No current window'); };
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Verify');
  assert.deepEqual(verify.went.at(-1), ['/onboarding/recovery-key', undefined, 'replace']);
  assert.equal(all('.setup-error').length, 0);
  // Kept until setup ends, so the dots and Back still count Restore on the steps after it (SET-102).
  assert.equal(verify.session.getItem('aux.setup.sign-in.v1'), '1');
});

for (const changed of [false, true]) test(`verification waits for Chromium's binding${changed ? ' and refuses a changed profile' : ''}`, async () => {
  const context = {profileId: 'P1', profilePath: '/Aux/Default', isRegularProfile: true, isOffTheRecord: false};
  const verify = await open({path: '/auth/sign-in/verify', query: {accountId: '7', email: 'person@example.com', startedAt: '1', signInAttemptId: 'att1', profileContext: JSON.stringify(context)}, profileContext: context});
  delete verify.profile!.bind;
  let reads = 0;
  verify.profile!.context = async () => ++reads < 3 ? context : {...context, profilePath: changed ? '/Aux/Other' : context.profilePath, boundAccountId: 7, boundUserId: 'U7', hasAccountSession: true, accountAuthPaused: false};
  const code = all<HTMLInputElement>('.setup-code')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
    code.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Verify');
  await act(async () => void await new Promise(resolve => setTimeout(resolve, 550)));
  assert.equal(reads, 3);
  if (changed) {
    assert.deepEqual(verify.went, []);
    assert.equal(all('[role="alert"]')[0]?.textContent, 'Profile account changed during sign-in.');
  } else assert.deepEqual(verify.went.at(-1), ['/onboarding/glance', undefined, 'replace']);
});

test('An existing account is CONFLICT: a toast and back to sign-in with the email kept', async () => {
  const signUp = await open({path: '/auth/sign-up', failing: {'accounts.auth.startEmailAuth': 'Account already exists. Sign in instead.', 'accounts.auth.startEmailAuth:code': 'CONFLICT'}});
  const email = all<HTMLInputElement>('input[type="email"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(email, 'person@example.com');
    email.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await press('Continue');
  assert.deepEqual(signUp.went.at(-1), ['/auth/sign-in', {email: 'person@example.com'}, 'replace']);
});

test("the dots count this person's steps after Welcome: seven for someone not signing in here; a bare page starts at Welcome", async () => {
  await open({path: '/onboarding/import-password'});
  assert.equal(all('.setup-dots li').length, 8);
  const bare = await open({path: '', storage: {'aux.setup.step.v1': '/onboarding/import-password'}});
  assert.deepEqual(bare.went[0], ['/onboarding/glance', {resume: '0'}, 'replace']);
});

test('recovery: Return in a word field submits, and Account settings open in this page’s place (SET-109, SET-110)', async () => {
  const env = await open({path: '/auth/recovery'});
  const first = all<HTMLInputElement>('.setup-recovery input.kit-input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(first, `${'abandon '.repeat(11)}about`);
    first.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => void all('.setup-recovery input.kit-input')[11]!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}) as never));
  await settled();
  assert.deepEqual([env.calls.filter(([what]) => what === 'accounts.auth.recoverSyncKey').length, env.calls.filter(([what]) => what === 'open' || what === 'in place')], [1, [['in place', 'aux-settings.html#/settings/account']]]);
});


const typeInto = (field: HTMLInputElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });

test('the recovery key: the words are shown, three typed back, and saved for this account before Restore', async () => {
  const env = await open({path: '/onboarding/recovery-key', session: {'aux.setup.sign-in.v1': '1'}});
  const words = all('.setup-recovery-key__words li').map(word => word.textContent!.slice(2));
  assert.deepEqual([title(), words.length, button('Next').disabled], ['Save your recovery key', 12, true]);
  await act(async () => all<HTMLInputElement>('.setup-recovery-key__tick input')[0]!.click());
  await press('Next');
  assert.equal(title(), 'Confirm your recovery key');
  const positions = all<HTMLInputElement>('.setup-recovery-key__confirm input').map(field => Number(field.getAttribute('aria-label')!.replace(/\D/g, '')) - 1);
  const fields = all<HTMLInputElement>('.setup-recovery-key__confirm input');
  for (const [index, field] of fields.entries()) await typeInto(field, index === 2 ? 'nope' : words[positions[index]!]!);
  await press('Save recovery key');
  assert.deepEqual([all('.setup-recovery-key__problem').map(line => line.textContent), env.calls.some(([what]) => what === 'accounts.auth.enrollSyncKeyRecovery')], [['Those words don’t match your new recovery key.'], false]);
  await typeInto(fields[2]!, words[positions[2]!]!);
  await press('Save recovery key');
  const enrolled = env.calls.find(([what]) => what === 'accounts.auth.enrollSyncKeyRecovery')?.[1] as Record<string, unknown>;
  assert.deepEqual([enrolled.expectedUserId, enrolled.expectedSyncGeneration, typeof enrolled.recoveryEntropyB64, env.session.getItem('aux.setup.recovery-key.v1'), env.went.at(-1)], ['u1', 1, 'string', 'done', ['/onboarding/restore']]);
});

test('the recovery key: skipping asks first, a new Mac enters its words, and an account that saved them before goes straight on', async () => {
  const skipping = await open({path: '/onboarding/recovery-key', session: {'aux.setup.sign-in.v1': '1'}});
  await press('Not now');
  assert.deepEqual([all('dialog[open] h2').map(heading => heading.textContent), skipping.went], [['Skip your recovery key?'], []]);
  await press('Skip', 'dialog[open]');
  assert.deepEqual(skipping.went, [['/onboarding/restore']]);

  const newMac = await open({path: '/onboarding/recovery-key', session: {'aux.setup.sign-in.v1': '1'}, keyStatus: {state: 'device_required', recoveryConfigured: true, syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'missing'}});
  assert.deepEqual([title(), all('.setup-recovery__grid input').length], ['Enter your recovery key', 12]);
  await typeInto(all<HTMLInputElement>('.setup-recovery__grid input')[0]!, 'abandon '.repeat(11) + 'about');
  await press('Continue');
  assert.deepEqual([newMac.calls.find(([what]) => what === 'accounts.auth.recoverSyncKey')?.[1], newMac.went.at(-1)], [{accountId: 4, recoveryEntropyB64: 'AAAAAAAAAAAAAAAAAAAAAA=='}, ['/onboarding/restore']]);

  const savedBefore = await open({path: '/onboarding/recovery-key', session: {'aux.setup.sign-in.v1': '1'}, keyStatus: {state: 'ready', canEnroll: true, recoveryConfigured: true, syncGeneration: 1, custodyMode: 'device_only'}});
  assert.deepEqual([savedBefore.went, savedBefore.session.getItem('aux.setup.recovery-key.v1')], [[['/onboarding/restore', undefined, 'replace']], 'none']);
});

test('Spaces an import brought over show in Make it yours, each with its emoji or a dot in its color', async () => {
  const spaces = {'aux.setup.pending-import.v1': JSON.stringify({sourceId: 'zen', sourceName: 'Zen', dataKinds: ['spaces', 'bookmarks'], destination: 'merge', sourceProfiles: [{id: '/Users/person/Library/Application Support/zen/Profiles/z1y2x3.Default (release)', name: 'Default (release)'}]})};
  const imported = await open({path: '/onboarding/import-browser/progress', browsers: 'more', session: spaces});
  assert.equal(imported.session.getItem('aux.setup.imported-spaces.v1'), '1');
  const withoutSpaces = await open({path: '/onboarding/import-browser/progress', session: PENDING});
  assert.equal(withoutSpaces.session.getItem('aux.setup.imported-spaces.v1'), null);
  await open({path: '/onboarding/make-it-yours', session: {'aux.setup.imported-spaces.v1': '1'}});
  assert.deepEqual([all('.setup-step__header p')[0]?.textContent, all('.setup-agent__spaces li').map(chip => chip.textContent), all<HTMLElement>('.setup-agent__dot')[0]?.style.background], ['Choose how Aux looks. Your imported Spaces keep their own colors.', ['🏡Home', 'Work'], '#abcdef']);
  await open({path: '/onboarding/make-it-yours'});
  assert.deepEqual([all('.setup-step__header p')[0]?.textContent, all('.setup-agent__spaces').length], ['Choose how Aux looks.', 0]);
});

test('ImportProgress does not auto-skip when bookmarks exceed the 200,000 cap, and Auth switch uses base setup-button', async () => {
  const overLimit = await open({
    path: '/onboarding/import-browser/progress',
    session: PENDING,
    onEnv: env => {
      env.importer!.getImportProgress = async () => ({jobId: 'job1', sourceId: 'chrome', state: 'succeeded', progress: 1, leftOutBookmarkCount: 42});
    },
  });
  assert.deepEqual(overLimit.went, [], 'waits for user to see over-limit notice instead of calling goOn');
  assert.ok(all('.setup-muted').some(line => line.textContent?.includes('42 bookmarks past the 200,000 limit stayed behind.')));
  await press('Next');
  assert.deepEqual(overLimit.went, [['/onboarding/import-password']]);

  await open({path: '/auth/sign-in'});
  const switchBtn = button("I don't have an account");
  assert.ok(switchBtn.classList.contains('setup-button'), 'Auth secondary wide button includes base setup-button');
  assert.ok(switchBtn.classList.contains('setup-button--wide'));
});
