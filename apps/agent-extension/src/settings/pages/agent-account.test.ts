// Settings → Agent and Account: the parts of their acceptance lists that need no screen.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatRestore, confirmPositions, deviceLine, fillWords, deviceName, formOf, initials, isCode, isConfirmed, isSameAccount, lastSynced, nameToSave, recoveryControl, recoveryKeyNext, recoveryText, shownName, syncPollMs, syncState, syncText, typedCode, syncFlagPatch, type Overview} from './account.ts';
import {appLine, asksBeforeActing, focusAfterRemoval, grantsByChat, instructionsFile, instructionsOf, macAccessRow, notificationDescription, notificationSummary, pickedFolder, ruleText, runtimeRow, withoutRoot, withoutRule, withRoot, withRule, withSandbox, type Permission} from './agent.ts';

test('Agent: the notification summary, and the instructions keep the file’s seeded start', () => {
  const none = {needsAttention: false, taskCompletions: false, routineCompletions: false};
  assert.deepEqual([notificationSummary({...none, needsAttention: true, taskCompletions: true, routineCompletions: true}), notificationSummary(none), notificationSummary({...none, taskCompletions: true}), notificationSummary({...none, taskCompletions: true, needsAttention: true}), notificationDescription(none)], ['Everything', 'Off', '1 categories', '2 categories', 'Task notifications are disabled']);
  const file = '# Agent Rules\n\n<!-- seeded -->\n\nShow prices in USD.\n';
  const {preamble, body} = instructionsOf(file);
  assert.deepEqual([body, instructionsFile(preamble, body), instructionsFile(preamble, '  '), instructionsOf('Just this.').preamble], ['Show prices in USD.', '# Agent Rules\n\n<!-- seeded -->\n\nShow prices in USD.\n', '# Agent Rules\n\n<!-- seeded -->\n\n', '# Agent Rules\n\n']);
});

test('Agent: every permission change keeps what it does not set; a folder is added once; a blank rule is none', () => {
  const permission: Permission = {sandbox: {enabled: true}, files: {readableRoots: ['/a'], writableRoots: [], outsideRead: 'ask'}, rules: {allow: [{type: 'tool', tool: 'read'}], deny: [], default: 'ask', approved: ['x']}};
  assert.deepEqual(withSandbox(permission, false), {...permission, sandbox: {enabled: false}});
  assert.equal(withRoot(permission, 'readableRoots', '/a'), permission);
  assert.deepEqual([withRoot(permission, 'writableRoots', '/b').files, withoutRoot(permission, 'readableRoots', '/a').files], [{readableRoots: ['/a'], writableRoots: ['/b'], outsideRead: 'ask'}, {readableRoots: [], writableRoots: [], outsideRead: 'ask'}]);
  assert.equal(withRule(permission, 'deny', '   '), permission);
  assert.deepEqual([withRule(permission, 'ask', ' bash ').rules, withoutRule(permission, 'allow', 0).rules?.allow], [{...permission.rules, ask: [{type: 'tool', tool: 'bash'}]}, []]);
  assert.deepEqual([ruleText({type: 'tool', tool: 'bash'}), ruleText({type: 'browser', action: 'read', url: 'https://a.example'}), ruleText({type: 'browser', action: 'modify'}), ruleText({type: 'network', url: 'https://b.example'})], ['bash', 'read https://a.example', 'modify', 'https://b.example']);
  assert.deepEqual([pickedFolder({status: 'cancelled'}), pickedFolder({status: 'ok', path: '/c'}), pickedFolder({status: 'unavailable'}), pickedFolder({status: 'ok'}), asksBeforeActing(null), asksBeforeActing('false'), asksBeforeActing('nonsense')], [undefined, {path: '/c'}, {toast: 'Folder picker is not available on this device.'}, {toast: 'Folder picker is not available on this device.'}, 'true', 'false', 'true']);
});

test('Agent: focus after removing an app, the helper’s access, a chat’s repeated actions and the runtime row', () => {
  assert.deepEqual([focusAfterRemoval(3, 0), focusAfterRemoval(3, 2), focusAfterRemoval(1, 0), appLine(new Set(['a', 'b', 'c']))], [0, 1, 'switch', 'Allowed in 3 chats. Agents in other chats still ask first.']);
  assert.equal(appLine(new Set(['a', '*'])), 'Allowed in every chat.');
  assert.deepEqual([macAccessRow(undefined), macAccessRow({available: true})?.isAllowed, macAccessRow({available: true, accessibility: true})?.description, macAccessRow({available: true, accessibility: true, screenRecording: true})?.isAllowed], [undefined, false, 'Allow Screen Recording to watch agents work in an app, and to let them look at its window.', true]);
  assert.deepEqual(grantsByChat([{id: '1', sessionId: 'a', title: 'One', kind: 'command', product: 'Codex'}, {id: '2', sessionId: 'b', kind: 'read', product: 'Codex'}, {id: '3', sessionId: 'a', kind: 'write', product: 'Codex'}]).map(chat => [chat.title, chat.grants.length]), [['One', 2], ['Untitled chat', 1]]);
  assert.deepEqual([runtimeRow({installed: true, version: '1'}, {state: 'failed', error: 'No disk space.'}), runtimeRow({installed: false}, {state: 'idle'}), runtimeRow({installed: true, version: '1', latestVersion: '2', updateAvailable: true}, {state: 'idle'}), runtimeRow({installed: false}, {state: 'running', percent: 40}), runtimeRow({installed: true, version: '2'}, undefined)], [{kind: 'failed', error: 'No disk space.'}, {kind: 'unused'}, {kind: 'version', line: '1 (2 is available)', action: 'Update', percent: undefined}, {kind: 'version', line: 'Not installed', action: 'Install', percent: 40}, {kind: 'version', line: '2', action: 'Reinstall', percent: undefined}]);
});

test('Account: the form, the name’s rules and the sign-in code', () => {
  assert.deepEqual([formOf({mode: 'local'}), formOf({mode: 'cloud', authStatus: 'paused'}), formOf({mode: 'cloud', authStatus: 'active'}), formOf({mode: 'cloud'})], ['local', 'paused', 'signed-in', 'signed-in']);
  const profile = {name: 'sam@example.com', email: 'sam@example.com'};
  assert.deepEqual([shownName(profile), shownName({name: 'Sam', email: 'sam@example.com'}), initials(profile), initials({name: 'Sam Q Person'})], ['', 'Sam', 'S', 'S']);
  assert.deepEqual([nameToSave('', profile), nameToSave(' Sam ', profile), nameToSave('Sam', {name: 'Sam'}), nameToSave('  ', {name: 'Sam'})], [undefined, {save: 'Sam'}, undefined, {error: 'Please enter your name'}]);
  assert.deepEqual([typedCode('ab-cd 12!34xyz'), isCode('ABCD1234'), isCode('ABCD123'), isCode('abcd1234')], ['ABCD1234', true, false, false]);
  // A pairing code (the portable CLI's) starts with a zero, which a letter O typed for it is read as, and is ten long.
  assert.deepEqual([typedCode('o w3xy-z9abc!'), typedCode('0w3xyz9abcdef'), isCode('0W3XYZ9ABC'), isCode('0W3XYZ9A'), isCode('W3XYZ9AB')], ['0W3XYZ9ABC', '0W3XYZ9ABC', true, false, true]);
  assert.deepEqual([deviceName({id: '1', platform: 'cli', isCurrent: false}), deviceLine({id: '1', platform: 'darwin', lastSeenAt: 1, appVersion: '1.0.0', isCurrent: true}, () => 'a day ago'), deviceLine({id: '1', platform: 'ios', isCurrent: false}, () => '')], ['Aux CLI', 'macOS • Last active a day ago • Aux 1.0.0', 'iOS']);
});

test('Account: the sync state’s precedence, its words, its polling and when Last synced shows', () => {
  const overview = (statuses: string[], more: Partial<Overview> = {}): Overview => ({enabled: true, organization: {status: 'done', lastSynced: 2_000}, progress: Object.fromEntries(statuses.map((status, at) => [`k${at}`, {status, ...(status === 'done' ? {lastSynced: 1_000 + at} : {})}])), ...more});
  assert.deepEqual([syncState(undefined), syncState({enabled: false}), syncState(overview(['idle', 'syncing', 'pending', 'error'])), syncState(overview(['idle', 'syncing', 'pending'])), syncState(overview(['idle', 'syncing'])), syncState(overview(['idle', 'done'])), syncState(overview(['done', 'off']))], ['loading', 'off', 'error', 'pending', 'syncing', 'idle', 'synced']);
  assert.deepEqual([syncText(undefined), syncText({enabled: false}), syncText(overview(['done'])), syncText(overview(['pending'])), syncText(overview(['error'])), syncText(overview(['done'], {progress: {chats: {status: 'error', error: 'Quota reached.'}}})), syncText(overview(['done'], {error: 'Signed out.'}))], ['Loading…', 'Sync is paused.', 'Up to date', 'Some changes are waiting to sync.', 'Sync couldn’t finish. It tries again on its own.', 'Quota reached.', 'Signed out.']);
  // A request's failure or a service code is not shown as it is: the state's words are (578 showed "Drive head failed: 400").
  assert.deepEqual([syncText(overview(['error'], {progress: {agent: {status: 'error', error: 'Drive head failed: 400'}}})), syncText(overview(['error'], {progress: {agent: {status: 'error', error: 'BROWSER_NOT_READY'}}})), syncText(overview(['error'], {progress: {agent: {status: 'error', error: 'TypeError: fetch failed'}}}))], ['Sync couldn’t finish. It tries again on its own.', 'Sync couldn’t finish. It tries again on its own.', 'Sync couldn’t finish. It tries again on its own.']);
  assert.deepEqual([syncText(overview(['error'], {progress: {agent: {status: 'error', error: 'Agent storage is full'}}})), syncText(overview(['error'], {error: 'Échec de la synchronisation.'}))], ['Agent storage is full', 'Échec de la synchronisation.'], 'a person\'s words without a stop, or not in English, are kept');
  assert.deepEqual([syncPollMs(undefined), syncPollMs(overview(['syncing'])), syncPollMs(overview(['idle'])), syncPollMs(overview(['done']))], [2_000, 2_000, 10_000, 30_000]);
  assert.deepEqual([lastSynced(overview(['done', 'done', 'off'])), lastSynced(overview(['done', 'syncing'])), lastSynced(undefined), lastSynced(overview(['done'], {organization: {status: 'done', lastSynced: 0}}))], [1_000, undefined, undefined, undefined], 'a zero time is never synced');
  assert.deepEqual([syncFlagPatch('sync', true), syncFlagPatch('syncChats', false)], [{sync: true, syncPreferencesVersion: 1}, {syncChats: false}]);
});

test('Account: browser data recovery reads its description in order and shows one control', () => {
  assert.equal(recoveryText(undefined, undefined), 'Save a recovery key for your encrypted browser data.', 'while the status loads');
  // A second Mac whose account saved its words: told to enter them, beside the Recover button.
  assert.equal(recoveryText({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', recoveryConfigured: true}, undefined), 'This Mac doesn’t have your sync key yet.\nEnter your 12-word recovery key to open your synced data here.');
  assert.equal(recoveryControl({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', recoveryConfigured: true}, false), 'recover');
  assert.deepEqual(
    [recoveryText({state: 'ready'}, 'It failed.'), recoveryText({state: 'device_required', canEnroll: false, localKeyStatus: 'missing'}, undefined), recoveryText({state: 'device_required', canEnroll: false, localKeyStatus: 'usable_ownerless'}, undefined), recoveryText({state: 'ready', recoveryConfigured: true, canEnroll: true}, undefined), recoveryText({state: 'ready', canEnroll: false}, undefined), recoveryText({state: 'ready', canEnroll: true}, undefined)],
    ['It failed.', 'This Mac doesn’t have your sync key yet.\nSave a recovery key on the Mac where sync works, then enter it here.', 'Couldn’t read the sync key on this Mac. Restart Aux. If that doesn’t help, Aux can’t replace the key this Mac keeps, and your synced data can’t be opened here.', 'Your saved recovery key can recover this browser data. It’s the only way to give a new Mac your sync key.', 'Save a recovery key. Without it, a new Mac can’t open your synced data, and nothing can be recovered if you lose the Macs that have it.', 'Save a recovery key. Without it, a new Mac can’t open your synced data, and nothing can be recovered if you lose the Macs that have it.'],
  );
  // An account from before still in escrow: a Mac with the key is told saving the words finishes end-to-end encryption, and
  // a Mac without it that the service gives it the key; a slot that keeps another key gets no control that could not help.
  const escrow = {custodyMode: 'escrow'};
  assert.deepEqual([recoveryText({state: 'ready', canEnroll: true, ...escrow}, undefined), recoveryText({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', ...escrow}, undefined), recoveryControl({state: 'device_required', canEnroll: false, localKeyStatus: 'missing', ...escrow}, false)],
    ['Save a recovery key to finish end-to-end encryption. Until you do, Aux’s service can still give your sync key to a new Mac.', 'This Mac gets your sync key from Aux’s service the next time it syncs.', 'none']);
  assert.deepEqual([recoveryControl({state: 'device_required', canEnroll: false, localKeyStatus: 'usable_owned', recoveryConfigured: true}, false), recoveryText({state: 'device_required', canEnroll: false, localKeyStatus: 'usable_owned'}, undefined)],
    ['none', 'This Mac keeps a different sync key for this account, and Aux can’t replace it, so your synced data can’t be opened here. Your other Macs aren’t affected.']);
  assert.deepEqual([recoveryControl(undefined, false), recoveryControl(undefined, true), recoveryControl({state: 'provisioning'}, false), recoveryControl({state: 'ready', canEnroll: true}, false), recoveryControl({state: 'ready', canEnroll: true, recoveryConfigured: true}, false), recoveryControl({state: 'device_required', canEnroll: false, recoveryConfigured: true}, false), recoveryControl({state: 'device_required', canEnroll: false}, false)], ['spinner', 'retry', 'spinner', 'enable', 'regenerate', 'recover', 'none']);
});

test("Chat restore reads the chats pass's restore once its total is known, and keeps it after the pass is synced", () => {
  const with_ = (restore: {completed: number; total: number | null} | undefined) => chatRestore({enabled: true, progress: {chats: {status: 'done', ...(restore ? {restore} : {})}}});
  assert.deepEqual([with_({completed: 229, total: 229}), with_({completed: 3, total: null}), with_(undefined), chatRestore(undefined)], [{completed: 229, total: 229}, undefined, undefined, undefined]);
});

test('Account: a recovery key is saved only for the account it was opened for, after three of its words come back', () => {
  const opened = {userId: 'u1', syncGeneration: 3};
  assert.equal(isSameAccount(opened, 'u1', {state: 'device_required', syncGeneration: 3, canEnroll: false}), false);
  assert.equal(recoveryControl({state: 'ready', canEnroll: false, recoveryConfigured: true}, false), 'regenerate');
  assert.deepEqual(
    [isSameAccount(opened, 'u1', {state: 'ready', syncGeneration: 3, canEnroll: true}), isSameAccount(opened, 'u2', {state: 'ready', syncGeneration: 3, canEnroll: true}), isSameAccount(opened, 'u1', {state: 'ready', syncGeneration: 4, canEnroll: true}), isSameAccount(opened, 'u1', {state: 'ready', syncGeneration: 3, canEnroll: false})],
    [true, false, false, true],
  );
  const values = [0.5, 0.5, 0.05, 0.95];
  assert.deepEqual(confirmPositions(() => values.shift()!), [0, 6, 11]);
  const words = 'a b c d e f g h i j k l'.split(' ');
  assert.deepEqual([isConfirmed(words, [0, 6, 11], [' A', 'g', 'l ']), isConfirmed(words, [0, 6, 11], ['a', 'g', 'k'])], [true, false]);
  assert.deepEqual([fillWords(['', '', ''], 0, 'Ab1c'), fillWords(['x', '', ''], 1, ' one two  three four'), fillWords(['x', 'y', 'z'], 2, '')], [['abc', '', ''], ['x', 'one', 'two'], ['x', 'y', '']]);
});

test('Account: Next on a new recovery key says which step is left and where it is, until the key is kept and the box ticked', () => {
  assert.deepEqual(recoveryKeyNext({isSaved: false, isTicked: false}), {problem: 'Save the file or copy the key first, so you have it somewhere safe.', focus: 'save'});
  assert.deepEqual(recoveryKeyNext({isSaved: false, isTicked: true}), {problem: 'Save the file or copy the key first, so you have it somewhere safe.', focus: 'save'});
  assert.deepEqual(recoveryKeyNext({isSaved: true, isTicked: false}), {problem: 'Tick the box to confirm you’ve saved your recovery key.', focus: 'tick'});
  assert.equal(recoveryKeyNext({isSaved: true, isTicked: true}), undefined);
});
