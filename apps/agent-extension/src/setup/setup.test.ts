// Setup's rules: the acceptance lists of setup.md and sign-in.md.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {restoreOf, splashTarget} from './steps.ts';
import {emailProblem} from './auth.ts';
import {keyFileText, newRecoveryKey} from '../platform/recovery-key.ts';
import {afterSignIn, afterVerifyFailure, isBindable, isSameProfile, needsSetup, startRefusal, attemptOf, attemptQuery, canContinue, canSubmitRecovery, canVerify, fromKeyFile, isAttemptGone, newCodeLabel, pasted, resendLabel, resendWait, typedDigits, pastedCode, verifyRefusal, words} from './auth.ts';
import {BOOKMARKS_FILE, bringable, browsers, canGoOn, defaultImportDestination, fileKinds, fileNote, fileOption, isZipFile, waitsForFile, detectedOf, hasEncryptedBookmarks, namedManagers, dialogSteps, firstChoice, followImport, followImports, importOptions, isDoneIn, isUnderWay, jobLine, jobsOf, jobStayedBehind, overallProgress, pendingProfile, startingChoice, keychainExplainer, kindsOf, overLimitLine, progressLine, skippedKinds, startingKinds, stayedBehind, targets, tiles, type KindId, type Progress, type Source} from './import.ts';
import {BOOKMARKS_SOURCE, IMPORT_SOURCES, standInImporter, type ImportResult} from './stand-in.ts';
import {canContinueRestore, canLeaveSync, confirmPrompt, forget, keepsRecoveryStep, recoveryNeed, isRestoreOver, isRestoreSettled, leaveSetup, neighbour, pressesWayOn, remember, restoreBar, restoreError, restoreHeading, restoreLines, restoreProgress, resumeAt, stepOf, stepsFor, STEP_KEY, whileRetrying, type Restore} from './steps.ts';

function storage(initial: Record<string, string> = {}) {
  const values = {...initial};
  return {values, getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => void (values[key] = value), removeItem: (key: string) => void delete values[key]};
}

// ---- The steps

test('the dots count this person’s steps: Recovery key and Restore only after sign-in; no Import or Make it yours after a restore that brought data', () => {
  assert.deepEqual(stepsFor({isSignedIn: false, hasRestoredData: false}), ['glance', 'import-browser', 'import-password', 'make-it-yours', 'permissions', 'ai', 'bring-work', 'support', 'done']);
  assert.deepEqual(stepsFor({isSignedIn: true, hasRestoredData: false}).slice(0, 4), ['glance', 'recovery-key', 'restore', 'import-browser']);
  assert.deepEqual(stepsFor({isSignedIn: true, hasRestoredData: true}), ['glance', 'recovery-key', 'restore', 'import-password', 'permissions', 'ai', 'bring-work', 'support', 'done']);
  assert.deepEqual(stepsFor({isSignedIn: true, hasRestoredData: false, needsRecoveryKey: false}).slice(0, 3), ['glance', 'restore', 'import-browser'], 'an account with nothing to do there skips the recovery key');
});

test('the recovery key step: save on a Mac that keeps the key, enter on a new Mac whose words hold it, wait while it comes', () => {
  const status = (more: object) => ({state: 'ready', canEnroll: true, recoveryConfigured: false, syncGeneration: 1, custodyMode: 'device_only', localKeyStatus: 'usable_owned', ...more});
  assert.deepEqual(
    [
      recoveryNeed(undefined),
      recoveryNeed(status({})),
      recoveryNeed(status({custodyMode: 'escrow'})),
      recoveryNeed(status({recoveryConfigured: true})),
      recoveryNeed(status({state: 'provisioning', canEnroll: false, localKeyStatus: 'missing'})),
      recoveryNeed(status({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', custodyMode: 'escrow'})),
      recoveryNeed(status({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', recoveryConfigured: true})),
      recoveryNeed(status({state: 'device_required', canEnroll: false, localKeyStatus: 'missing'})),
      recoveryNeed(status({state: 'device_required', canEnroll: false, localKeyStatus: 'mismatched', recoveryConfigured: true})),
    ],
    ['wait', 'save', 'save', 'saved', 'wait', 'wait', 'enter', 'none', 'none'],
  );
  assert.deepEqual([keepsRecoveryStep('save', false), keepsRecoveryStep('saved', false), keepsRecoveryStep('none', false), keepsRecoveryStep('saved', true)], [true, false, false, true], 'saved before setup leaves the steps; saved here stays for Back');
  assert.equal(confirmPrompt([2, 6, 10]), 'Type words 3, 7, and 11 from the key you saved.');
});

test('each step’s way on and back follow this person’s steps', () => {
  const guest = {isSignedIn: false, hasRestoredData: false};
  const restored = {isSignedIn: true, hasRestoredData: true};
  assert.deepEqual([neighbour('glance', guest, 1), neighbour('import-browser', guest, -1), neighbour('restore', restored, 1), neighbour('import-password', restored, -1), neighbour('import-password', restored, 1), neighbour('done', guest, 1), neighbour('glance', guest, -1)], ['import-browser', 'glance', 'import-password', 'restore', 'permissions', undefined, undefined]);
});

test('Welcome resumes at the remembered step; forgetting clears the step and the restore mark', () => {
  const kept = storage();
  remember(kept, 'glance');
  assert.equal(resumeAt(kept), undefined, 'Welcome itself is never remembered');
  remember(kept, 'permissions');
  assert.deepEqual([kept.values[STEP_KEY], resumeAt(kept), resumeAt(storage({[STEP_KEY]: '/onboarding/nonsense'}))], ['/onboarding/permissions', 'permissions', undefined]);
  kept.setItem('aux.setup.restored.v1', '1');
  forget(kept);
  assert.deepEqual(kept.values, {});
  assert.deepEqual([stepOf('#/onboarding/ai'), stepOf('#/onboarding/import-browser/progress'), stepOf('#/onboarding/elsewhere'), stepOf('')], [{step: 'ai', isProgress: false}, {step: 'import-browser', isProgress: true}, undefined, undefined]);
});

test('Enter presses the way on, except from a control, in a dialog, on a repeat, or with a modifier', () => {
  const press = (more: object = {}) => pressesWayOn({key: 'Enter', repeat: false, hasModifier: false, targetTag: 'BODY', isLink: false, isDialogOpen: false, ...more});
  assert.deepEqual([press(), press({targetTag: 'DIV'}), press({targetTag: 'INPUT'}), press({targetTag: 'BUTTON'}), press({targetTag: 'SELECT'}), press({targetTag: 'TEXTAREA'}), press({isLink: true}), press({isDialogOpen: true}), press({repeat: true}), press({hasModifier: true}), press({key: ' '})], [true, true, false, false, false, false, false, false, false, false, false]);
});

test('Restore’s headings, its progress line, its errors, and when Continue shows', () => {
  assert.deepEqual([restoreHeading(undefined)[0], restoreHeading({state: 'finishing'})[0], restoreHeading({state: 'stalled'})[0], restoreHeading({state: 'complete'})[0], restoreHeading({state: 'empty'})[0], restoreHeading({state: 'paused'})[0]],
    ['Bringing over your Spaces and chats', 'Finishing up', 'This is taking longer than expected', 'Your data is ready', 'You’re signed in', 'Sync is paused']);
  assert.deepEqual([restoreProgress({state: 'waiting', completed: 12, total: 40}), restoreProgress({state: 'waiting'}), restoreError({state: 'waiting', error: 'account-changed'}), restoreError({state: 'waiting', error: 'could-not-start'}), restoreError({state: 'complete'})], ['12 of 40 chats restored', undefined, 'The account changed. Sign in again to restore your data.', 'Restore could not start. Sign in again to try again.', undefined]);
  assert.deepEqual([undefined, {state: 'waiting'} as const, {state: 'waiting', error: 'failed'} as const, {state: 'finishing'} as const, {state: 'stalled'} as const, {state: 'complete'} as const, {state: 'paused'} as const, {state: 'empty'} as const].map(canContinueRestore), [false, false, true, true, true, true, true, true]);
});

test('Restore while other parts still come: what is named, the bar, the errors with Retry, and what the footer offers (note 03)', () => {
  const chats = {completed: 315, total: 315};
  const finishing: Restore = {state: 'finishing', hasData: true, ...chats, remaining: [{part: 'spaces', completed: 120, total: 400}, {part: 'settings'}]};
  assert.deepEqual([restoreLines(finishing), restoreBar(finishing), restoreError(finishing)], [['Still restoring: Spaces and pins (120 of 400), Settings', '315 of 315 chats restored'], {value: 120, max: 400}, undefined], 'the bar is the Spaces’, not the chats’ full one');
  const uncounted: Restore = {state: 'finishing', ...chats, remaining: [{part: 'settings'}, {part: 'agent'}]};
  assert.deepEqual([restoreLines(uncounted)[0], restoreBar(uncounted)], ['Still restoring: Settings, Memory and skills', {}], 'with no count the bar runs without a value');
  const waiting: Restore = {state: 'waiting', completed: 12, total: 40, remaining: [{part: 'chats'}, {part: 'spaces'}]};
  assert.deepEqual([restoreLines(waiting), restoreBar(waiting), restoreBar({state: 'waiting'}), restoreBar(undefined)], [['12 of 40 chats restored'], {value: 12, max: 40}, {}, undefined]);
  const failed: Restore = {...finishing, error: 'failed'};
  assert.deepEqual([restoreError(failed), restoreError({...failed, detail: 'Can’t reach your Aux account yet. Retrying…'}), restoreBar(failed), restoreLines(failed)[0]],
    ['Sync couldn’t finish. It tries again on its own.', 'Can’t reach your Aux account yet. Retrying…', undefined, 'Still restoring: Spaces and pins (120 of 400), Settings']);
  const stalled: Restore = {...finishing, state: 'stalled'};
  assert.deepEqual([restoreError(stalled), restoreBar(stalled), restoreLines(stalled)], ['Not restored yet: Spaces and pins (120 of 400), Settings', undefined, ['315 of 315 chats restored']]);
  assert.deepEqual([whileRetrying(stalled).state, whileRetrying({...stalled, remaining: [{part: 'chats'}]}).state, whileRetrying(failed)], ['finishing', 'waiting', failed], 'Retry’s pass shows a stalled restore under way again');
  assert.deepEqual([undefined, waiting, finishing, failed, stalled, {state: 'complete'} as const, {state: 'paused'} as const, {state: 'waiting', error: 'account-changed'} as const].map(canLeaveSync),
    [{isOffered: true, isDisabled: false}, {isOffered: true, isDisabled: false}, {isOffered: true, isDisabled: false}, {isOffered: true, isDisabled: false}, {isOffered: true, isDisabled: false}, {isOffered: false, isDisabled: false}, {isOffered: false, isDisabled: false}, {isOffered: true, isDisabled: true}]);
  assert.deepEqual([waiting, finishing, stalled, {state: 'complete'} as const, {state: 'empty'} as const, {state: 'paused'} as const].map(each => [isRestoreSettled(each), isRestoreOver(each)]),
    [[false, false], [false, false], [false, false], [true, true], [true, true], [true, false]], 'a stalled restore is still read: it completes when its parts do; only a finished one moves on');
});

// ---- Import

// The sources as the browser gives them (the stand-in's rows): each with the profiles the importer can read and the kinds it
// brings. Brave is installed with no data yet; Vivaldi's profiles could not be read.
const {chrome, arc, safari, firefox, edge} = IMPORT_SOURCES;
const SOURCES: Source[] = [chrome, arc, safari, firefox, {...edge, id: 'brave', name: 'Brave', installed: false, profiles: []}, edge, {...edge, id: 'vivaldi', name: 'Vivaldi', profiles: []}];
const completed = (targetId: string, source: Source) => ({targetId, dataKinds: kindsOf(source).map(kind => kind.id)});
const DETECTED = [{id: 'chrome', lastUsedAt: 50, profiles: [{id: 'Default', name: 'Personal', lastUsedAt: 50}, {id: 'Profile 1', name: 'Work', lastUsedAt: 20}, {id: 'Profile 9', name: 'Only the daemon saw it', lastUsedAt: 90}]}, {id: 'arc', lastUsedAt: 10}, {id: 'edge', lastUsedAt: 30}];

test('targets: a file target, one per profile the importer lists, or the source; detected and already imported are marked; the first choice', () => {
  const all = targets(SOURCES, DETECTED, [completed('chrome:Default', chrome)]);
  assert.deepEqual(all.map(target => [target.id, target.kind, target.detected, target.alreadyImported, target.description, target.lastUsedAt]), [
    ['chrome:Default', 'profile', true, true, 'Personal', 50], ['chrome:Profile 1', 'profile', true, false, 'Work', 20], ['arc:Default', 'profile', true, false, 'Default', 10], ['safari', 'file', true, false, undefined, 0],
    [`firefox:${firefox.profiles[0]!.id}`, 'profile', true, false, 'default-release', 0], ['edge:Default', 'profile', true, false, 'Default', 30], ['vivaldi', 'source', true, false, undefined, 0],
  ], 'the profile ids are the importer\'s own (the ones startImport takes); the daemon only says when each was last used');
  assert.deepEqual([firstChoice(all)?.id, firstChoice(all.map(target => ({...target, detected: false})))?.id, firstChoice(all.map(target => ({...target, alreadyImported: true})))?.id, firstChoice([])], ['chrome:Profile 1', 'chrome:Profile 1', 'chrome:Default', undefined]);
});

test('resume only unfinished categories on a source profile, including legacy and file receipts', () => {
  const all = targets(SOURCES, DETECTED, [
    {targetId: 'chrome:Default', dataKinds: ['bookmarks']},
    'chrome:Profile 1',
    {targetId: 'safari', dataKinds: ['bookmarks', 'history', 'passwords']},
  ]);
  const [partial, legacy] = all;
  assert.equal(partial!.alreadyImported, false);
  assert.deepEqual(startingKinds(chrome, partial), ['history', 'tabs', 'cookies', 'extensions', 'passwords']);
  assert.equal(legacy!.alreadyImported, false);
  assert.deepEqual(startingKinds(chrome, legacy), startingKinds(chrome));
  const file = all.find(each => each.sourceId === 'safari');
  assert.equal(file?.alreadyImported, false);
  assert.deepEqual(startingKinds(safari, file), ['bookmarks', 'history', 'passwords']);
});

test('tiles: Arc first, then by last use; the fourth and later fold into Others; an imported browser is marked', () => {
  const all = browsers(targets(SOURCES, DETECTED, []));
  assert.deepEqual(all.map(browser => browser.sourceId), ['arc', 'chrome', 'edge', 'safari', 'firefox', 'vivaldi']);
  assert.deepEqual([tiles(all).shown.map(browser => browser.name), tiles(all).others.length, tiles(all.slice(0, 3)).others.length, tiles(all.slice(0, 1)).shown.length], [['Arc', 'Google Chrome', 'Microsoft Edge'], 3, 0, 1]);
  assert.deepEqual(browsers(targets(SOURCES, DETECTED, [completed('chrome:Default', chrome), completed('chrome:Profile 1', chrome), completed('arc:Default', arc)])).filter(browser => browser.isImported).map(browser => browser.sourceId), ['arc', 'chrome']);
});

test('the dialog’s steps, the kinds each source brings in order with Default search engine off until ticked, and when it may go on', () => {
  const all = browsers(targets(SOURCES, DETECTED, []));
  const [arc, chrome] = [all[0]!, all[1]!];
  assert.deepEqual([dialogSteps(false, arc), dialogSteps(false, chrome), dialogSteps(true, chrome), dialogSteps(true, undefined)], [['data'], ['profile', 'data'], ['browser', 'profile', 'data'], ['browser', 'data']]);
  assert.deepEqual([kindsOf(undefined).map(kind => kind.label), startingKinds(undefined).includes('searchEngine'), startingKinds({id: 'x', name: 'X', supportedDataKinds: ['history', 'bookmarks', 'searchEngine']})], [['Spaces and pins', 'Bookmarks', 'History', 'Open tabs', 'Stay signed in to sites', 'Extensions', 'Passwords', 'Default search engine'], false, ['bookmarks', 'history']]);
  // What each importer says it brings (`supportedDataKinds`), the default search engine among them for the Chromium browsers and Firefox;
  // Firefox's passwords with its primary password when one is set.
  const ids = (source: Source) => kindsOf(source).map(kind => kind.id);
  assert.deepEqual([ids(IMPORT_SOURCES.arc), ids(IMPORT_SOURCES.chrome), ids(IMPORT_SOURCES.firefox), ids(IMPORT_SOURCES.safari)], [
    ['spaces', 'bookmarks', 'history', 'tabs', 'cookies', 'extensions', 'passwords', 'searchEngine'], ['bookmarks', 'history', 'tabs', 'cookies', 'extensions', 'passwords', 'searchEngine'], ['bookmarks', 'history', 'cookies', 'passwords', 'searchEngine'], ['bookmarks', 'history', 'passwords'],
  ]);
  assert.equal(kindsOf({id: 'x', name: 'X', supportedDataKinds: ['history'], ...{categories: ['searchEngine']}}).some(kind => kind.id === 'searchEngine'), false, 'only the kinds the importer says it brings, never its internal categories');
  const target = arc.targets[0]!;
  assert.deepEqual([canGoOn('data', [target], ['history']), canGoOn('data', [target], []), canGoOn('browser', [target], []), canGoOn('data', [], ['history']), canGoOn('data', [{...target, alreadyImported: true}], ['history'])], [true, false, true, false, false]);
});

test('several profiles of one browser come over in one import: all with data left start ticked, a kind is imported only when every ticked one has it, and each profile is its own job', () => {
  const all = browsers(targets(SOURCES, DETECTED, [{targetId: 'chrome:Default', dataKinds: ['history', 'bookmarks']}]));
  const chrome = all.find(browser => browser.sourceId === 'chrome')!;
  const [personal, work] = [chrome.targets[0]!, chrome.targets[1]!];
  assert.deepEqual(startingChoice(chrome).map(target => target.description), ['Personal', 'Work'], 'both profiles, though Personal brought some kinds over');
  assert.deepEqual(startingChoice(browsers(targets(SOURCES, DETECTED, [completed('chrome:Default', IMPORT_SOURCES.chrome)])).find(browser => browser.sourceId === 'chrome')).map(target => target.description), ['Work'], 'a profile with nothing left is not ticked');
  assert.deepEqual([isDoneIn('history', [personal]), isDoneIn('history', [personal, work]), isDoneIn('history', []), startingKinds(IMPORT_SOURCES.chrome, [personal, work]).includes('history'), startingKinds(IMPORT_SOURCES.chrome, [personal]).includes('history')], [true, false, false, true, false]);
  assert.equal(canGoOn('profile', [personal, work], []), true);
  const pending = {sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['bookmarks', 'history', 'passwords'] as KindId[], destination: 'group' as const, sourceProfiles: [pendingProfile(personal), pendingProfile(work)]};
  assert.deepEqual(pending.sourceProfiles, [{id: 'Default', name: 'Personal', completedKinds: ['history', 'bookmarks']}, {id: 'Profile 1', name: 'Work'}]);
  const jobs = jobsOf(pending);
  assert.deepEqual(jobs.map(job => importOptions(pending, job)), [{sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: ['passwords'], destination: 'group'}, {sourceId: 'chrome', sourceProfileId: 'Profile 1', dataKinds: ['bookmarks', 'history', 'passwords'], destination: 'group'}], 'each profile leaves out what it brought over before');
  assert.deepEqual(jobsOf({...pending, dataKinds: ['history']}).map(job => job.profile?.name), ['Work'], 'a profile with nothing left to bring is dropped');
  assert.deepEqual(jobsOf({sourceId: 'safari', sourceName: 'Safari', dataKinds: ['history'], destination: 'merge'}), [{kinds: ['history']}]);
  // The bar and the line for a run of two.
  assert.deepEqual([overallProgress({state: 'running', progress: 0.5}, 1, 2), overallProgress({state: 'queued'}, 0, 2), overallProgress({state: 'queued'}, 0, 1), overallProgress({state: 'running', progress: 0.3}, 0, 1)], [0.75, 0, undefined, 0.3]);
  assert.deepEqual([jobLine('Bringing over history…', jobs[1], 1, 2, true), jobLine('Bringing over history…', jobs[1], 0, 1, true), jobLine('Bringing over history…', jobs[0], 0, 1, false)], ['Work (2 of 2) · Bringing over history…', 'Work · Bringing over history…', 'Bringing over history…']);
  assert.deepEqual([jobStayedBehind({job: jobs[1]!, progress: {state: 'succeeded', skippedDataKinds: ['passwords']}}, true), jobStayedBehind({job: jobs[1]!, progress: {state: 'succeeded', skippedDataKinds: ['passwords']}}, false), jobStayedBehind({job: jobs[1]!, progress: {state: 'succeeded'}}, true)], ['Work: Imported everything except passwords.', 'Imported everything except passwords.', undefined]);
});

test('defaultImportDestination: group for 2+ profiles or an existing install; merge only for a single profile in fresh onboarding or non-profile sources', () => {
  const all = targets(SOURCES, DETECTED, []);
  const personal = all.find(target => target.id === 'chrome:Default')!;
  const work = all.find(target => target.id === 'chrome:Profile 1')!;
  const safariFile = all.find(target => target.id === 'safari')!;
  const vivaldi = all.find(target => target.id === 'vivaldi')!;
  assert.equal(defaultImportDestination([personal], false), 'merge');
  assert.equal(defaultImportDestination([personal, work], false), 'group');
  assert.equal(defaultImportDestination([personal], true), 'group');
  assert.equal(defaultImportDestination([personal, work], true), 'group');
  assert.equal(defaultImportDestination([{...personal, alreadyImported: true}, work], false), 'merge', 'already-imported profiles do not count toward the 2+ threshold');
  assert.equal(defaultImportDestination([{...personal, alreadyImported: true}, work], true), 'group');
  assert.deepEqual([defaultImportDestination([safariFile], false), defaultImportDestination([safariFile], true), defaultImportDestination([vivaldi], true), defaultImportDestination([], true)], ['merge', 'merge', 'merge', 'merge']);
});

test('the keychain explainer: its storage name and what comes over; none for Firefox, Zen, Windows, an export file, or an import without sign-ins', () => {
  assert.deepEqual(keychainExplainer('chrome', 'Google Chrome', ['history', 'cookies', 'passwords'], false), {title: 'macOS will ask about Chrome Safe Storage', text: 'macOS will ask to let Aux read Chrome Safe Storage, so your site sign-ins and your passwords come over.'});
  assert.equal(keychainExplainer('helium', 'Helium', ['passwords'], false)?.text, 'macOS will ask to let Aux read Helium Storage Key, so your passwords come over.');
  // Current Chromium keeps bookmarks encrypted: reading them asks too, and only when they're ticked.
  const dia: Source = {id: 'dia', name: 'Dia', profiles: [{id: 'Default', name: 'Work', encryptedBookmarks: true}, {id: 'Profile 1', name: 'Home'}]};
  const target = (profileId: string) => ({id: `dia:${profileId}`, kind: 'profile' as const, sourceId: 'dia', profileId, label: 'Dia', detected: true, alreadyImported: false, completedKinds: [], lastUsedAt: 0});
  assert.deepEqual([hasEncryptedBookmarks(dia, [target('Default')]), hasEncryptedBookmarks(dia, [target('Profile 1')]), hasEncryptedBookmarks(undefined, [target('Default')])], [true, false, false]);
  assert.equal(keychainExplainer('dia', 'Dia', ['bookmarks', 'history'], false, true)?.text, 'macOS will ask to let Aux read Dia Safe Storage, so your bookmarks come over.');
  assert.equal(keychainExplainer('aside', 'Aside', ['bookmarks', 'cookies', 'passwords'], false, true)?.text, 'macOS will ask to let Aux read Aside Safe Storage, so your bookmarks, your site sign-ins, and your passwords come over.');
  assert.deepEqual([keychainExplainer('dia', 'Dia', ['history', 'spaces'], false, true), keychainExplainer('dia', 'Dia', ['bookmarks'], true, true)], [undefined, undefined]);
  assert.deepEqual([keychainExplainer('firefox', 'Firefox', ['cookies'], false), keychainExplainer('zen', 'Zen', ['passwords'], false), keychainExplainer('arc', 'Arc', ['cookies'], true), keychainExplainer('arc', 'Arc', ['history', 'bookmarks'], false), keychainExplainer('safari', 'Safari', ['history', 'passwords'], false)], [undefined, undefined, undefined, undefined, undefined]);
});

test('what stayed behind is said in plain words', () => {
  assert.deepEqual([overLimitLine(0), overLimitLine(1), overLimitLine(1234)], [undefined, 'One bookmark past the 200,000 limit stayed behind.', '1,234 bookmarks past the 200,000 limit stayed behind.']);
  assert.deepEqual([stayedBehind([]), stayedBehind(['cookies']), stayedBehind(['cookies', 'passwords', 'tabs'])], [undefined, 'Imported everything except site sign-ins.', 'Imported everything except site sign-ins, passwords, and open tabs.']);
});

// ---- Sign-in

test('Continue needs an email; the code page’s state reads back from its address', () => {
  assert.deepEqual([canContinue('', false), canContinue('  ', false), canContinue('a@b.c', true), canContinue('a@b.c', false)], [false, false, false, true]);
  const attempt = {accountId: 4, email: 'a@b.c', startedAt: 1_700_000_000_000, signInAttemptId: 'att1'};
  assert.deepEqual([attemptOf(new URLSearchParams(attemptQuery(attempt))), attemptOf(new URLSearchParams('email=a@b.c'))], [attempt, undefined]);
});

test('Verify needs six characters, and the consent box where it is asked; a terms change asks it, unticked, with the new version', () => {
  assert.deepEqual([verifyRefusal('12345', true), verifyRefusal('123456', false), verifyRefusal('123456', true), canVerify('123456', true, false), canVerify('123456', true, true), canVerify('123456', false, false)], ['Enter the 6-digit verification code.', 'Agree to the terms to continue.', undefined, true, false, false]);
  assert.deepEqual([verifyRefusal('123456', false, false), canVerify('123456', false, false, false)], [undefined, true], 'signing in asks no consent');
  assert.deepEqual([afterVerifyFailure({}, '2026-11-05'), afterVerifyFailure({code: 'TERMS_CHANGED', termsVersion: '2027-01-01', title: 'The terms changed.'}, '2026-11-05'), afterVerifyFailure({code: 'CONSENT_REQUIRED'}, '2026-11-05')], [{message: 'Verification code is invalid or expired.', unticks: false, asksConsent: false, isCodeWrong: false, termsVersion: '2026-11-05'}, {message: 'The terms changed.', unticks: true, asksConsent: true, isCodeWrong: false, termsVersion: '2027-01-01'}, {message: 'Verification code is invalid or expired.', unticks: true, asksConsent: true, isCodeWrong: false, termsVersion: '2026-11-05'}]);
  // Only the service's refusal of the code marks the boxes: an outage (SERVICE_UNAVAILABLE) or a limit does not (SET-106).
  assert.deepEqual([afterVerifyFailure({code: 'INVALID_CODE', title: 'Invalid or expired verification code.'}, '2026-11-05').isCodeWrong, afterVerifyFailure({code: 'SERVICE_UNAVAILABLE'}, '2026-11-05').isCodeWrong, afterVerifyFailure({code: 'RATE_LIMITED'}, '2026-11-05').isCodeWrong], [true, false, false]);
});

test('an attempt is gone only on the daemon\'s CONFLICT with no app code; its button keeps the wait between two codes', () => {
  assert.deepEqual([isAttemptGone({code: 'CONFLICT'}), isAttemptGone({code: 'CONFLICT', appCode: 'AUX_ACCOUNT_SLOT_RETAINS_OTHER_USER'}), isAttemptGone({code: 'BAD_REQUEST'}), isAttemptGone({})], [true, false, false, false]);
  assert.deepEqual([newCodeLabel(0), newCodeLabel(19)], ['Send a new code', 'Send a new code (19s)']);
});

test('where the app goes after signing in', () => {
  assert.deepEqual([afterSignIn({isFromSetup: true, hasUnfinishedSetup: true}), afterSignIn({isFromSetup: false, hasUnfinishedSetup: true}), afterSignIn({isFromSetup: false, hasUnfinishedSetup: false})], ['restore', 'setup', 'chats']);
});

test('recovery: a paste spreads across the fields from where it lands; all twelve words are required', () => {
  const empty = Array<string>(12).fill('');
  assert.deepEqual(words('  Apple  BANANA\ncherry '), ['apple', 'banana', 'cherry']);
  assert.deepEqual([pasted(empty, 2, 'Apple Banana').slice(0, 5), pasted(empty, 10, 'a b c d').slice(9), pasted(empty, 0, 'one two three four five six seven eight nine ten eleven twelve thirteen').length], [['', '', 'apple', 'banana', ''], ['', 'a', 'b'], 12]);
  const full = pasted(empty, 0, 'one two three four five six seven eight nine ten eleven Twelve');
  assert.deepEqual([canSubmitRecovery(empty, false), canSubmitRecovery(full, true), canSubmitRecovery(pasted(empty, 0, 'one'), false), full.at(-1)], [false, false, true, 'twelve']);
});

test('the native import: the options the browser takes, its job as the pages read it, and the line that follows it', () => {
  const work = {id: 'Profile 1', name: 'Work'};
  const pending = {sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history', 'passwords'] as ('history' | 'passwords')[], destination: 'group' as const, sourceProfiles: [work]};
  assert.deepEqual(importOptions(pending, {profile: work, kinds: ['passwords']}), {sourceId: 'chrome', sourceProfileId: 'Profile 1', dataKinds: ['passwords'], destination: 'group'});
  // An export file goes as its bytes, under the name each importer reads it by; a profile import never carries one.
  const file = {fileName: 'export.zip', data: new Uint8Array([80, 75, 3, 4]).buffer};
  assert.deepEqual(importOptions({sourceId: 'safari', sourceName: 'Safari', dataKinds: ['history'], destination: 'merge'}, {kinds: ['history']}, file), {sourceId: 'safari', dataKinds: ['history'], destination: 'merge', safariArchive: file});
  assert.deepEqual(importOptions({sourceId: 'orion', sourceName: 'Orion', dataKinds: ['bookmarks'], destination: 'merge'}, {kinds: ['bookmarks']}, file), {sourceId: 'orion', dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: file});
  assert.deepEqual(importOptions(pending, {profile: work, kinds: ['history']}, file), {sourceId: 'chrome', sourceProfileId: 'Profile 1', dataKinds: ['history'], destination: 'group'});
  assert.deepEqual([isUnderWay({state: 'queued'}), isUnderWay({state: 'running'}), isUnderWay({state: 'succeeded'})], [true, true, false]);
  assert.deepEqual([progressLine({state: 'queued'}), progressLine({state: 'running', currentDataKind: 'history'}), progressLine({state: 'running', currentDataKind: 'cookies'}), progressLine({state: 'running', currentDataKind: 'paymentCards'}), progressLine({state: 'running', progress: 0.1})],
    ['Getting your browser data ready…', 'Bringing over history…', 'Bringing over site sign-ins…', 'Getting your browser data ready…', 'Getting your browser data ready…']);
  assert.deepEqual([skippedKinds({state: 'succeeded', skippedDataKinds: ['cookies', 'unknown']}), skippedKinds({state: 'failed', skippedDataKinds: ['cookies']}), skippedKinds({state: 'succeeded'})], [['cookies'], [], []]);
});

test('export files: any browser\'s bookmarks HTML, and Safari\'s bookmarks HTML or browsing data ZIP, each under the name the importer reads it by; Safari read where it keeps its bookmarks needs no file', () => {
  const html = {fileName: 'Bookmarks.html', data: new TextEncoder().encode('<!DOCTYPE NETSCAPE-Bookmark-file-1>').buffer};
  const zip = {fileName: 'Safari Export.zip', data: new Uint8Array([80, 75, 3, 4, 20]).buffer};
  assert.deepEqual([isZipFile(html), isZipFile(zip), isZipFile({fileName: 'empty.zip', data: new Uint8Array([80, 75, 5, 6]).buffer}), isZipFile({fileName: 'nothing', data: new ArrayBuffer(0)})], [false, true, true, false]);
  assert.deepEqual([fileOption('safari', html), fileOption('safari', zip), fileOption('orion', zip), fileOption(BOOKMARKS_FILE, html)], ['bookmarksFile', 'safariArchive', 'bookmarksFile', 'bookmarksFile']);
  const pending = (sourceId: string) => ({sourceId, sourceName: sourceId, dataKinds: ['bookmarks'] as KindId[], destination: 'merge' as const});
  assert.deepEqual([importOptions(pending('safari'), {kinds: ['bookmarks']}, html), importOptions(pending(BOOKMARKS_FILE), {kinds: ['bookmarks']}, html), importOptions(pending('safari'), {kinds: ['bookmarks']})], [
    {sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: html},
    {sourceId: BOOKMARKS_FILE, dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: html},
    {sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge'},
  ]);
  const direct: Source = {...safari, readsBookmarks: true};
  assert.deepEqual([fileKinds(chrome, undefined), fileKinds(safari, undefined), fileKinds(safari, html), fileKinds(safari, zip), fileKinds(direct, undefined), fileKinds(direct, zip)], [undefined, undefined, ['bookmarks'], undefined, ['bookmarks'], undefined]);
  assert.deepEqual([waitsForFile(safari, undefined), waitsForFile(safari, html), waitsForFile(direct, undefined), waitsForFile(chrome, undefined), waitsForFile(BOOKMARKS_SOURCE, undefined)], [true, false, false, false, true]);
  const wanted: KindId[] = ['bookmarks', 'history', 'passwords'];
  assert.deepEqual([bringable(wanted, safari, html), bringable(wanted, safari, zip), bringable(wanted, direct, undefined)], [['bookmarks'], wanted, ['bookmarks']]);
  assert.deepEqual([fileNote(wanted, safari, html), fileNote(wanted, direct, undefined), fileNote(['bookmarks'], safari, html), fileNote(wanted, safari, zip), fileNote(wanted, safari, undefined)], [
    'A bookmarks file brings bookmarks only. For history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.',
    'Without a file, only bookmarks come over. For history and passwords too, choose the ZIP from File › Export Browsing Data to File… in Safari.',
    undefined, undefined, undefined,
  ]);
  assert.equal(keychainExplainer(BOOKMARKS_FILE, 'Bookmarks file (HTML)', ['bookmarks'], false, true), undefined, 'a file asks macOS nothing');
  assert.deepEqual(browsers(targets([BOOKMARKS_SOURCE, chrome, arc], DETECTED, [])).map(browser => [browser.sourceId, browser.targets.map(target => target.kind)]), [['arc', ['profile']], ['chrome', ['profile', 'profile']], [BOOKMARKS_FILE, ['file']]], 'the bookmarks file comes after every browser');
  // The browser sends the bookmarks file's name in English only; the page names it in the reader's language.
  const german = {getMessage: (key: string) => (key === 'own@fa55c3f7fd' ? 'Lesezeichendatei (HTML)' : '')};
  const before = (globalThis as {chrome?: unknown}).chrome;
  (globalThis as {chrome?: unknown}).chrome = {i18n: german};
  try {
    assert.equal(browsers(targets([BOOKMARKS_SOURCE, chrome], DETECTED, [])).at(-1)!.name, 'Lesezeichendatei (HTML)');
  } finally {
    (globalThis as {chrome?: unknown}).chrome = before;
  }
});

test('the importer refuses a bookmarks file as the browser does: only for a file source, with its bytes, for bookmarks alone; Safari without a file only when its bookmarks are readable', async () => {
  const importer = standInImporter([chrome, {...safari, readsBookmarks: true}, {...safari, id: 'orion', name: 'Orion', supportedDataKinds: ['bookmarks']}, BOOKMARKS_SOURCE], []);
  const start = (options: object) => (importer.startImport as (options: object) => Promise<{jobId: string}>)(options);
  const html = {fileName: 'Bookmarks.html', data: new TextEncoder().encode('<!DOCTYPE NETSCAPE-Bookmark-file-1>').buffer};
  await assert.rejects(start({sourceId: BOOKMARKS_FILE, dataKinds: ['bookmarks'], destination: 'merge'}), /Choose a bookmarks file to import/);
  await assert.rejects(start({sourceId: 'orion', dataKinds: ['bookmarks'], destination: 'merge'}), /Choose a bookmarks file to import/);
  await assert.rejects(start({sourceId: 'safari', dataKinds: ['bookmarks', 'history'], destination: 'merge', bookmarksFile: html}), /A bookmarks file brings over bookmarks only/);
  await assert.rejects(start({sourceId: 'chrome', sourceProfileId: 'Default', dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: html}), /A bookmarks file is only valid for a file import/);
  await assert.rejects(start({sourceId: 'safari', dataKinds: ['history'], destination: 'merge'}), /Without its export file, only Safari's bookmarks come over/);
  await assert.rejects((standInImporter([safari], []).startImport as (options: object) => Promise<unknown>)({sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge'}), /Safari import requires safariArchive\.data/);
  assert.deepEqual(await Promise.all([start({sourceId: BOOKMARKS_FILE, dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: html}), start({sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge', bookmarksFile: html}), start({sourceId: 'safari', dataKinds: ['bookmarks'], destination: 'merge'})]), [{jobId: 'job1'}, {jobId: 'job1'}, {jobId: 'job1'}]);
});

test('an import is started and followed as the browser serves it: the options pass its checks, startImport answers the id alone, and the job is read to its end', async () => {
  const calls: unknown[][] = [];
  const importer = standInImporter(Object.values(IMPORT_SOURCES), calls, () => 'partial');
  const ask = <Reply,>(method: string, parameter: unknown) => (importer[method] as (parameter: unknown) => Promise<Reply>)(parameter);
  const follow = async (options: object) => {
    const readings: Progress[] = [];
    return {last: await followImport(ask, options, reading => void readings.push(reading), () => true), readings};
  };
  const {last, readings} = await follow(importOptions({sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history'], destination: 'merge'}, {profile: {id: 'Profile 1', name: 'Work'}, kinds: ['history', 'cookies', 'passwords']}));
  assert.deepEqual(readings.map(reading => [reading.jobId, reading.state]), [['job1', 'queued'], ['job1', 'succeeded']], 'queued from the id alone, then the job as it is read');
  assert.deepEqual([skippedKinds(last), last.skippedMessage, last.leftOutBookmarkCount], [['cookies', 'passwords'], 'macOS didn\'t let Aux read this browser\'s sign-ins. Try again and choose Always Allow.', 12]);
  // What the pages sent before is refused, as the browser refuses it; so is an archive sent as text.
  await assert.rejects(follow({sourceId: 'chrome', sourceProfileId: 'Profile 1', categories: ['history']}), /Invalid import options/);
  await assert.rejects(follow({sourceId: 'safari', dataKinds: ['history'], destination: 'merge', safariArchive: {fileName: 'export.zip', data: 'PK'}}), /Safari import requires safariArchive\.data/);
  await assert.rejects(follow(importOptions({sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history'], destination: 'merge'}, {profile: {id: 'Profile 9', name: 'Gone'}, kinds: ['history']})), /Selected source profile is unavailable/);
});

test('several profiles run one after another: a refused or failed job stops the run there, and each finished job says how it ended', async () => {
  const calls: unknown[][] = [];
  let outcome: ImportResult = 'partial';
  const importer = standInImporter(Object.values(IMPORT_SOURCES), calls, () => outcome);
  const ask = <Reply,>(method: string, parameter: unknown) => (importer[method] as (parameter: unknown) => Promise<Reply>)(parameter);
  const pending = {sourceId: 'chrome', sourceName: 'Google Chrome', dataKinds: ['history', 'passwords'] as KindId[], destination: 'merge' as const, sourceProfiles: [{id: 'Default', name: 'Personal'}, {id: 'Profile 1', name: 'Work'}]};
  const places: number[] = [];
  const results = await followImports(ask, pending, jobsOf(pending), undefined, (_, at) => void places.push(at), () => true, error => (error as Error).message);
  assert.deepEqual([results.map(result => [result.job.profile?.name, result.progress.state, skippedKinds(result.progress)]), [...new Set(places)], calls.map(([, options]) => (options as {sourceProfileId: string}).sourceProfileId)], [[['Personal', 'succeeded', ['cookies', 'passwords']], ['Work', 'succeeded', ['cookies', 'passwords']]], [0, 1], ['Default', 'Profile 1']]);
  outcome = 'failed';
  assert.deepEqual((await followImports(ask, pending, jobsOf(pending), undefined, () => {}, () => true, () => '')).map(result => result.progress.state), ['failed'], 'the second profile waits for Try again');
  outcome = 'succeeded';
  const gone = {...pending, sourceProfiles: [{id: 'Profile 9', name: 'Gone'}, {id: 'Profile 1', name: 'Work'}]};
  assert.deepEqual((await followImports(ask, gone, jobsOf(gone), undefined, () => {}, () => true, error => (error as Error).message)).map(result => [result.progress.state, result.progress.errorMessage]), [['failed', 'Selected source profile is unavailable']]);
});

test('leaving setup: the setup window hands off to the browser; a page the browser refuses, or a browser without the hand-off, leaves by the tab', async () => {
  const left: string[] = [];
  leaveSetup(async () => undefined, () => left.push('the setup window'));
  leaveSetup(async () => Promise.reject(new Error('Only the setup window can finish setup')), () => left.push('refused'));
  leaveSetup(undefined, () => left.push('no hand-off'));
  await new Promise(resolve => setTimeout(resolve));
  assert.deepEqual(left, ['no hand-off', 'refused']);
});

test('the code takes digits only; Resend waits sixty seconds and counts them down; a key file fills the twelve fields', () => {
  assert.deepEqual([typedDigits('12 a3-4567'), typedDigits('')], ['123456', '']);
  assert.deepEqual([pastedCode('Nov 26, 2026 — your code is 282254.'), pastedCode('Your Aux sign-in code is 282254. It expires in 10 minutes.'), pastedCode('28 22 54')], ['282254', '282254', '282254'], 'a paste takes the code standing on its own, not a date\'s digits');
  assert.deepEqual([resendWait(1_000, 1_000), resendWait(1_000, 31_500), resendWait(1_000, 61_000), resendLabel(29), resendLabel(0)], [60, 30, 0, 'Resend code (29s)', 'Resend code']);
  const key = newRecoveryKey();
  assert.deepEqual(fromKeyFile(keyFileText(key.words, new Date('2026-12-04T10:00:00Z'))), {fields: key.words, isComplete: true});
  const short = fromKeyFile(' 01. One two\nthree ');
  assert.deepEqual('fields' in short && [short.isComplete, short.fields.slice(0, 4)], [false, ['one', 'two', 'three', '']]);
  assert.match((fromKeyFile('Dear diary, '.repeat(10)) as {problem: string}).problem, /doesn’t hold a recovery key/);
  // Pasting the whole saved file into any field fills all twelve with the key.
  assert.deepEqual(pasted(Array(12).fill(''), 5, keyFileText(key.words, new Date())), key.words);
  // Twelve words that pass the checksum inside a longer run of list words may be a chance match: they fill the fields,
  // and nothing is sent until the person sends it.
  const run = `${key.words.join(' ')} about`;
  assert.deepEqual(fromKeyFile(run), {fields: key.words, isComplete: false});
  assert.deepEqual(pasted(Array(12).fill(''), 0, run), key.words);
});

test('after the code: a popup window closes; setup is needed for a hosted account never finished or a local one, unless finished here or paused', () => {
  assert.equal(afterSignIn({isFromSetup: false, hasUnfinishedSetup: false, isPopup: true}), 'close');
  assert.deepEqual(
    [needsSetup({id: 1, onboardingCompletedAt: null}, false), needsSetup({id: 1, onboardingCompletedAt: '2026-01-01'}, false), needsSetup({id: 1, mode: 'local', onboardingCompletedAt: '2026-01-01'}, false), needsSetup({id: 1, mode: 'local'}, true), needsSetup({id: 1, authStatus: 'paused', onboardingCompletedAt: null}, false)],
    [true, false, true, false, false],
  );
  assert.deepEqual([startRefusal({code: 'CONFLICT', message: ''}).kind, startRefusal({appCode: 'AUX_LOCAL_ACCOUNT_ALREADY_SIGNED_IN'}).title, startRefusal({title: 'Nope'}).title], ['exists', 'This account is already signed in.', 'Nope']);
  assert.deepEqual([isBindable({profileId: 'P1'}), isBindable({profileId: 'P1', isRegularProfile: false}), isBindable(null), isSameProfile({profileId: 'P1', bindingVersion: 2}, {profileId: 'P1', bindingVersion: 3})], [true, false, false, false]);
});

test('the splash entry: a hosted account to where it belongs, a second profile to sign-up, anyone else to Welcome', () => {
  assert.deepEqual(
    [
      splashTarget({mode: 'cloud', onboardingCompletedAt: null}, 0, false),
      splashTarget({mode: 'cloud', onboardingCompletedAt: '2026-01-01'}, 0, false),
      splashTarget({mode: 'cloud', onboardingCompletedAt: null}, 0, true),
      splashTarget({mode: 'cloud', authStatus: 'paused'}, 1, false),
      splashTarget({mode: 'local'}, 0, false),
      splashTarget(null, 2, false),
    ],
    ['/onboarding/glance', 'chats', 'chats', '/auth/sign-up', '/onboarding/glance', '/auth/sign-up'],
  );
});

test('a read of the restore: the account first (signed in, the same user), then the first restore (setup.md 4)', () => {
  const cloud = {mode: 'cloud', userId: 'u1'};
  assert.deepEqual(
    [
      restoreOf(undefined, null, undefined),
      restoreOf({mode: 'local'}, null, {status: 'syncing'}),
      restoreOf({mode: 'cloud', userId: 'u2'}, 'u1', {status: 'syncing'}),
      restoreOf(cloud, 'u1', undefined),
      restoreOf(cloud, 'u1', {status: 'none'}),
      restoreOf(cloud, null, {status: 'pending', remaining: ['agent', 'chats'], phases: {chats: {restore: {completed: 3, total: 9}}}}),
      restoreOf(cloud, 'u1', {status: 'complete', hasRemoteData: false}),
      restoreOf(cloud, 'u1', {status: 'complete', hasRemoteData: true}),
      restoreOf(cloud, 'u1', {status: 'paused'}),
      restoreOf(cloud, 'u1', {status: 'syncing', hasRemoteData: true, remaining: ['spaces', 'settings'], phases: {chats: {restore: {completed: 9, total: 9}}, spaces: {restore: {completed: 2, total: 6}}, settings: {restore: {completed: 0, total: 1}}}}),
      restoreOf(cloud, 'u1', {status: 'syncing', remaining: ['spaces'], phases: {spaces: {restore: {completed: 0, total: 0}}}}),
      restoreOf(cloud, 'u1', {status: 'error', error: 'Can’t reach your Aux account yet. Retrying…', remaining: ['chats']}),
      restoreOf(cloud, 'u1', {status: 'error', error: 'Drive head failed: 400', remaining: ['spaces']}),
      restoreOf(cloud, 'u1', {status: 'needs-attention', hasRemoteData: true, remaining: ['agent', 'chats'], phases: {chats: {restore: {completed: 3, total: 9}}}}),
    ],
    [
      {state: 'waiting', error: 'account-changed'},
      {state: 'waiting', error: 'account-changed'},
      {state: 'waiting', error: 'account-changed'},
      {state: 'waiting', error: 'could-not-start'},
      {state: 'waiting', error: 'could-not-start'},
      {state: 'waiting', remaining: [{part: 'chats'}, {part: 'agent'}], completed: 3, total: 9},
      {state: 'empty'},
      {state: 'complete', hasData: true},
      {state: 'paused'},
      {state: 'finishing', remaining: [{part: 'spaces', completed: 2, total: 6}, {part: 'settings'}], hasData: true, completed: 9, total: 9},
      {state: 'finishing', remaining: [{part: 'spaces'}]},
      {state: 'waiting', remaining: [{part: 'chats'}], error: 'failed', detail: 'Can’t reach your Aux account yet. Retrying…'},
      {state: 'finishing', remaining: [{part: 'spaces'}], error: 'failed'},
      {state: 'stalled', remaining: [{part: 'chats'}, {part: 'agent'}], hasData: true, completed: 3, total: 9},
    ],
  );
});

test('an email must be valid; a + subaddress is', () => {
  assert.deepEqual([emailProblem(''), emailProblem('a@b.co'), emailProblem('a+b@c.co'), emailProblem('nobody'), emailProblem('a@b')], [undefined, undefined, undefined, 'Please enter a valid email address', 'Please enter a valid email address']);
  assert.deepEqual([canContinue('a@b.co', false), canContinue('a+b@c.co', false)], [true, true]);
});

test("the daemon's detected browsers: each by its source id, last used when its newest profile was; one not listed is left out; password managers named from their own list", () => {
  assert.deepEqual(detectedOf([{name: 'Google Chrome', profiles: [{id: 'Default', name: 'Personal', visitsLast7Days: 3, lastUsedAt: 20}, {id: 'Profile 1', name: 'Work', visitsLast7Days: 1, lastUsedAt: 50}]}, {name: 'Netscape', profiles: []}, {name: 'Safari', profiles: [{id: 'Default', name: 'Default', visitsLast7Days: 0}]}]), [
    {id: 'chrome', lastUsedAt: 50, profiles: [{id: 'Default', name: 'Personal', lastUsedAt: 20}, {id: 'Profile 1', name: 'Work', lastUsedAt: 50}]},
    {id: 'safari', profiles: [{id: 'Default', name: 'Default'}]},
  ]);
  assert.deepEqual(namedManagers([{id: 'bitwarden'}, {id: 'mystery'}], [{id: 'bitwarden', name: 'Bitwarden'}]), [{id: 'bitwarden', name: 'Bitwarden'}, {id: 'mystery', name: 'mystery'}]);
});

test('a browser setup has no icon for keeps the installed app icon the browser sent, on its targets and its tile', () => {
  const icon = 'data:image/png;base64,AAAA';
  const all = targets([{id: 'vivaldi', name: 'Vivaldi', installed: true, icon, profiles: [{id: 'Default', name: 'Default'}]}], [], []);
  assert.equal(all[0]?.icon, icon);
  assert.equal(browsers(all)[0]?.icon, icon);
});
