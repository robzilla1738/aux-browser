import assert from 'node:assert/strict';
import {test} from 'node:test';

const {createAlerts, stripMarkdown, clickPath, WINDOW_GONE} = await import(new URL('../src/engine/alerts.ts', import.meta.url).href);

function harness(options = {}) {
  const world = {chat: {id: 'c1', title: 'Fix the build', trigger: {type: 'user'}, updatedAt: '2026-11-13T10:00:00Z', readAt: '2026-11-13T09:00:00Z',
    browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}}, preferences: {}, sound: {enabled: true, custom: null}, connected: true, foreground: false,
    gate: true, policy: {isRoutine: false, enabled: true}, ...options};
  const commands = [], logs = [], pushes = [], read = [], recorded = [];
  const alerts = createAlerts({
    chat: () => world.chat, preferences: () => world.preferences, sound: () => world.sound, connected: () => world.connected, foreground: () => world.foreground,
    attentionCue: () => world.gate, routinePolicy: () => world.policy,
    command: async (method, params, route) => {
      if (world.gone?.includes(route.windowId)) throw new Error(WINDOW_GONE);
      commands.push([method, params, route]);
    },
    currentWindow: async () => world.current, record: (_a, chat, cue) => void recorded.push([chat.id, cue.title, cue.message, cue.clickPath]),
    markRead: (_a, id) => void read.push(id), push: {suspension: (_a, _c, request) => pushes.push(['suspension', request.kind]), completion: (_a, _c, verdict) => pushes.push(['completion', verdict.skipped])},
    log: message => void logs.push(message),
  });
  return {alerts, world, commands, logs, pushes, read, recorded};
}
const shown = h => h.commands.map(([method, params]) => [method, params.title, params.message, params.sound]);

test('each needs-you kind shows its notification; an approval on screen and a sub-agent\'s approval do not', async () => {
  const h = harness();
  await h.alerts.suspension(0, 'c1', {id: 's1', kind: 'approval', toolCallId: 't1', request: {scope: {type: 'file', path: '/x/notes.md', mode: 'read'}}});
  await h.alerts.suspension(0, 'c1', {id: 's2', kind: 'ask-user-question', request: {questions: [{question: ' Which branch? '}]}});
  await h.alerts.suspension(0, 'c1', {id: 's3', kind: 'action-confirmation', request: {artifactType: 'email-draft'}});
  await h.alerts.suspension(0, 'c1', {id: 's4', kind: 'action-confirmation', request: {title: ' Send it ', message: ' To Alex '}});
  assert.deepEqual(shown(h), [['Aux.showNotification', 'Allow Aux to do this action?', 'Read notes.md', undefined], ['Aux.showNotification', 'Aux needs your answer', 'Which branch?', 'notification'],
    ['Aux.showNotification', 'Review draft', 'A task is waiting for your confirmation.', 'notification'], ['Aux.showNotification', 'Send it', 'To Alex', 'notification']]);
  assert.deepEqual(h.commands[0], ['Aux.showNotification', {title: 'Allow Aux to do this action?', message: 'Read notes.md', contextMessage: 'Fix the build', clickPath: '/u/0/tasks/c1', type: 'basic', requireInteraction: true},
    {accountId: 0, profileId: 'Default', browserMode: 'default', windowId: 7}]);
  assert.equal(h.pushes.length, 4);

  const front = harness({foreground: true});
  await front.alerts.suspension(0, 'c1', {kind: 'approval', request: {}});
  assert.deepEqual([front.commands, front.logs], [[], ['[SessionSuspensionNotification] session=c1 kind=approval skipped: session-visible']]);
  const child = harness({chat: {id: 'c1', trigger: {type: 'subagent'}}});
  await child.alerts.suspension(0, 'c1', {kind: 'approval', request: {}});
  assert.deepEqual([child.commands, child.pushes], [[], []]);
  const away = harness({connected: false});
  await away.alerts.suspension(0, 'c1', {kind: 'ask-user-question', request: {}});
  assert.deepEqual([away.commands, away.pushes, away.logs], [[], [['suspension', 'ask-user-question']], ['[SessionSuspensionNotification] session=c1 kind=ask-user-question skipped: bridge-disconnected']], 'the phone push goes first');
  for (const [options, why] of [[{chat: {id: 'c1', ephemeral: true}}, 'ephemeral'], [{preferences: {needsAttention: false}}, 'setting-off'], [{gate: false}, 'gate']]) {
    const quiet = harness(options);
    await quiet.alerts.suspension(0, 'c1', {kind: 'ask-user-question', request: {}});
    assert.deepEqual([quiet.commands, quiet.logs.at(-1)], [[], `[SessionSuspensionNotification] session=c1 kind=ask-user-question skipped: ${why}`]);
  }
});

test('each completion verdict is logged; the phone hears every one; a run on screen plays the sound and is marked read', async () => {
  const message = {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: '## Done\n\nThe **build** passes.'}]};
  const h = harness();
  await h.alerts.completion(0, 'c1', {message});
  assert.deepEqual(h.commands[0][1], {title: 'Fix the build', message: 'Done\n\nThe build passes.', clickPath: clickPath(0, 'c1'), type: 'basic', requireInteraction: true, sound: 'success'});
  for (const [options, given, why] of [[{chat: {id: 'c1', trigger: {type: 'user'}, ephemeral: true}}, message, 'ephemeral'], [{}, undefined, 'no-final-message'],
    [{}, {...message, stopReason: 'aborted'}, 'stop-reason:aborted'], [{}, {...message, stopReason: 'error'}, 'stop-reason:error'], [{preferences: {taskCompletions: false}}, message, 'setting-off'],
    [{policy: {isRoutine: true, enabled: false}}, message, 'setting-off'], [{connected: false}, message, 'bridge-disconnected'],
    [{chat: {id: 'c1', trigger: {type: 'user'}, updatedAt: '2026-11-13T10:00:00Z', readAt: '2026-11-13T11:00:00Z'}}, message, 'already-read'], [{gate: false}, message, 'gate']]) {
    const quiet = harness(options);
    await quiet.alerts.completion(0, 'c1', {message: given});
    assert.deepEqual([quiet.commands, quiet.logs.at(-1), quiet.pushes.length], [[], `[TaskCompletionNotification] session=c1 skipped: ${why}`, 1], why);
  }
  const front = harness({foreground: true, sound: {enabled: true, custom: {mimeType: 'audio/wav', data: 'UklG'}}});
  await front.alerts.completion(0, 'c1', {message});
  assert.deepEqual([front.commands.map(([method, params]) => [method, params]), front.read], [[['Aux.playNotificationSound', {sound: 'success', customSound: {mimeType: 'audio/wav', data: 'UklG'}}]], ['c1']]);
  const silent = harness({sound: {enabled: false, custom: null}});
  await silent.alerts.completion(0, 'c1', {message});
  assert.equal(silent.commands[0][1].silent, true);
  assert.equal('sound' in silent.commands[0][1], false);
  const other = harness({chat: {id: 'c1', trigger: {type: 'routine'}}});
  await other.alerts.completion(0, 'c1', {message});
  assert.deepEqual([other.commands, other.pushes], [[], []], 'only a person\'s chats and standalone routines');
});

test('markdown is converted to readable plain text', () => {
  assert.equal(stripMarkdown('# Title\r\n\r\n> quote\n- item **bold** and _it_ ~~gone~~\n\n\n\n```js\ncode()\n```\nSee [docs](https://x.test) ![pic](a.png)<br>end</p>\n| a | b |\n|---|---|'),
    'Title\n\nquote\nitem bold and it gone\n\ncode()\n\nSee docs pic\nend\n\n| a | b |');
});

test('the phone push: once per request and run, a failed run but never a stopped one, never thrown into the alerts', async () => {
  const {createRemotePush} = await import(new URL('../src/remote/push.ts', import.meta.url).href);
  const posts = [], chat = {id: 'c1', title: 'Fix the build'}, settle = () => new Promise(resolve => setImmediate(resolve));
  const push = createRemotePush({state: () => ({enabled: true, hostId: 'h'}), device: async () => ({platform: 'macos'}), post: async (_a, body) => void posts.push(body),
    foreground: () => false, present: async () => true, unread: () => true, remembered: 2});
  for (const id of ['a', 'a', 'b', 'c']) push.suspension(0, chat, {id, kind: 'approval'});
  await settle();
  push.suspension(0, chat, {id: 'a', kind: 'approval'});
  const policy = {isRoutine: false, enabled: true}, preferences = {taskCompletions: true};
  push.completion(0, chat, {message: {stopReason: 'stop'}, run: {id: 7}, skipped: null, policy, preferences});
  push.completion(0, chat, {message: {stopReason: 'aborted'}, run: {id: 8}, skipped: 'stop-reason:aborted', policy, preferences});
  push.completion(0, chat, {message: {stopReason: 'error'}, run: {id: 9}, skipped: 'stop-reason:error', policy, preferences});
  await settle();
  assert.deepEqual(posts.map(body => [body.notification.kind, body.notification.suspension]), [['approval', 'a'], ['approval', 'b'], ['approval', 'c'], ['approval', 'a'], ['done', undefined], ['failed', undefined]],
    'past two remembered requests, the oldest is forgotten');
  assert.deepEqual(posts[0], {hostId: 'h', localAccountId: 0, device: {platform: 'macos'}, notification: {kind: 'approval', sessionId: 'c1', suspension: 'a', title: 'Fix the build'}});
  assert.deepEqual(posts.slice(-2).map(body => body.notification.source), ['chat', 'chat']);
  push.completion(0, {id: 'r1', title: 'Morning brief'}, {message: {stopReason: 'stop'}, run: {id: 1}, skipped: null, policy: {isRoutine: true, enabled: true}, preferences});
  await settle();
  assert.deepEqual(posts.at(-1).notification, {kind: 'done', sessionId: 'r1', title: 'Morning brief', source: 'routine'}, 'a routine\'s result says so');
  const broken = createRemotePush({state: () => ({enabled: true, hostId: 'h'}), device: async () => ({}), post: async () => {}, foreground: () => { throw Error('not ready'); },
    present: async () => true, unread: () => true});
  assert.equal(broken.suspension(0, chat, {id: 's', kind: 'approval'}), undefined);

  // A failed post is not remembered as sent: the same alert is tried again instead of being lost.
  let failures = 1;
  const retried = [], retry = createRemotePush({state: () => ({enabled: true, hostId: 'h'}), device: async () => ({}),
    post: async (_account, body) => { retried.push(body); if (failures--) throw Error('offline'); },
    foreground: () => false, present: async () => true, unread: () => true});
  retry.suspension(0, chat, {id: 'retry', kind: 'approval'});
  await settle();
  retry.suspension(0, chat, {id: 'retry', kind: 'approval'});
  await settle();
  assert.equal(retried.length, 2);
});

test('the phone stays quiet only while the chat is on screen and someone is at the Mac, and a needs-you alert starts the Live Activity', async () => {
  const {createRemotePush} = await import(new URL('../src/remote/push.ts', import.meta.url).href);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const run = async ({viewing, present}) => {
    const posts = [], started = [];
    const push = createRemotePush({state: () => ({enabled: true, hostId: 'h'}), device: async () => ({}), post: async (_a, body) => void posts.push(body.notification.kind),
      foreground: () => viewing, present: async () => present, unread: () => false,
      startActivity: async (accountId, chat, phase, startedAt) => void started.push([accountId, chat.id, chat.title, chat.provider, phase, startedAt])});
    push.suspension(4, {id: 'c1', title: 'Fix the build', latestRun: {startedAt: '2026-12-09T20:00:00.000Z'}, model: {provider: 'claude-code'}}, {id: 's1', kind: 'approval'});
    push.completion(4, {id: 'c1', title: 'Fix the build'}, {message: {stopReason: 'stop'}, run: {id: 1}, skipped: null, policy: {isRoutine: false, enabled: true}, preferences: {taskCompletions: true}});
    await settle();
    await settle();
    return {posts, started};
  };
  assert.deepEqual(await run({viewing: true, present: true}), {posts: [], started: []}, 'viewing at the Mac: quiet');
  assert.deepEqual(await run({viewing: true, present: false}), {posts: ['approval', 'done'], started: [[4, 'c1', 'Fix the build', 'claude-code', 'waiting', Date.parse('2026-12-09T20:00:00.000Z')]]},
    'the chat on screen with nobody at the Mac: the phone hears it, read or not');
  assert.deepEqual((await run({viewing: false, present: true})).posts, ['approval'], 'not on screen: the alert goes; a read result does not');
});

test('an approval alert says which standing allow its card offers, and that it offers no Allow when the card refuses', async () => {
  const {approvalStanding} = await import(new URL('../src/agent/approvals.ts', import.meta.url).href);
  const tool = (args, extra = {}) => ({scope: {type: 'tool', tool: 'bash', args}, ...extra});
  const cli = (kind, options) => tool({auxApproval: {kind, options}});
  assert.deepEqual(approvalStanding(cli('exec', ['once', 'always-for-this-chat', 'decline'])), {standing: 'chat'});
  assert.deepEqual(approvalStanding(cli('write', ['once', 'always-for-this-chat', 'decline'])), {standing: 'file'});
  assert.deepEqual(approvalStanding(cli('exec', ['once', 'decline', 'reply'])), {}, 'a CLI card without it offers none');
  assert.deepEqual(approvalStanding(tool({command: 'ls'})), {standing: 'always'});
  assert.deepEqual(approvalStanding({scope: {type: 'file', path: '/a', mode: 'write'}}), {standing: 'always'});
  assert.deepEqual(approvalStanding(tool({risk: 'needs-you'})), {}, 'a hand-off asks every time');
  assert.deepEqual(approvalStanding(tool({risk: 'consequential'})), {}, 'a commit without its site grants nothing');
  assert.deepEqual(approvalStanding(tool({risk: 'consequential', site: 'a.com'}, {canGrant: true})), {standing: 'always'});
  assert.deepEqual(approvalStanding(tool({}, {once: true})), {});
  assert.deepEqual(approvalStanding(tool({}, {source: {taskId: 't'}})), {}, "a sub-agent's request");
  assert.deepEqual(approvalStanding({scope: {type: 'tool', tool: 'routine_update', args: {}}, once: true, canGrant: false, refusal: null}), {});
  assert.deepEqual(approvalStanding(tool({}, {refusal: 'More access than this chat.'})), {refused: true});
  assert.deepEqual(approvalStanding(undefined), {}, 'nothing to approve, no card');
});

test('the Mac counts as in use while unlocked with input in the last two minutes', async () => {
  const {parseMacPresence, macPresence} = await import(new URL('../src/lifecycle/mac-presence.ts', import.meta.url).href);
  const hid = ns => `| |     "HIDIdleTime" = ${ns}`;
  assert.equal(parseMacPresence({hid: hid(30e9), root: '"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})'}), true);
  assert.equal(parseMacPresence({hid: hid(121e9), root: ''}), false, 'idle past two minutes');
  assert.equal(parseMacPresence({hid: hid(1e9), root: '"IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes})'}), false, 'locked');
  assert.equal(parseMacPresence({hid: '', root: ''}), false, 'unreadable counts as away');
  let reads = 0, now = 0;
  const probe = macPresence(async file => { reads++; return file.includes('ioreg') ? hid(1e9) : ''; }, () => now);
  await probe();
  await probe();
  now += 6_000;
  await probe();
  assert.equal(reads, process.platform === 'darwin' ? 4 : 0, 'one ioreg pair per few seconds');
});

test('a chat whose window is gone (made by an earlier launch) alerts in the profile\'s current window, else is kept in the inbox only', async () => {
  const done = {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'one'}]};
  const moved = harness({gone: [7], current: 12});
  await moved.alerts.completion(0, 'c1', {message: done});
  assert.deepEqual(moved.commands.map(([method, , route]) => [method, route.windowId]), [['Aux.showNotification', 12]]);
  assert.ok(moved.logs.some(line => /window 7 is gone; sent to window 12/.test(line)) && moved.logs.some(line => /session=c1 sending$/.test(line)));
  assert.deepEqual(moved.recorded, []);

  const nowhere = harness({gone: [7], current: undefined});
  await nowhere.alerts.completion(0, 'c1', {message: done});
  assert.deepEqual(nowhere.commands, []);
  assert.deepEqual(nowhere.recorded, [['c1', 'Fix the build', 'one', '/u/0/tasks/c1']]);
  assert.ok(nowhere.logs.some(line => /session=c1 inbox$/.test(line)), 'logged, not failed');

  for (const [binding, gone] of [[{profileId: 'Default', browserMode: 'default', windowId: 7}, [7, 12]], [{profileId: 'Old', browserMode: 'default'}, [undefined, 12]]]) {
    const changed = harness({gone, current: 12});
    changed.world.chat = {...changed.world.chat, browserBinding: binding};
    await changed.alerts.completion(0, 'c1', {message: done});
    assert.deepEqual([changed.commands, changed.recorded], [[], [['c1', 'Fix the build', 'one', '/u/0/tasks/c1']]]);
    assert.ok(changed.logs.some(line => /is gone; window 12 refused too/.test(line)) && changed.logs.some(line => /session=c1 inbox$/.test(line)));
  }

  const needsYou = harness({gone: [7], current: 12});
  await needsYou.alerts.suspension(0, 'c1', {id: 's1', kind: 'ask-user-question', request: {questions: [{question: 'Which?'}]}});
  assert.deepEqual(needsYou.commands.map(([method, , route]) => [method, route.windowId]), [['Aux.showNotification', 12]]);

  // Any other refusal is the delivery's own failure, as before.
  const other = harness();
  other.alerts = createAlerts({...Object.fromEntries(['chat', 'preferences', 'sound', 'connected', 'foreground', 'attentionCue', 'routinePolicy', 'markRead', 'log'].map(name => [name, {
    chat: () => other.world.chat, preferences: () => ({}), sound: () => ({enabled: true, custom: null}), connected: () => true, foreground: () => false, attentionCue: () => true,
    routinePolicy: () => ({isRoutine: false, enabled: true}), markRead: () => {}, log: () => {}}[name]])),
    command: async () => { throw new Error('The browser refused.'); }, currentWindow: async () => 12, record: () => assert.fail('not kept')});
  await assert.rejects(other.alerts.completion(0, 'c1', {message: done}), /The browser refused\./);
});

test('a run made, read and finished within one second still alerts (D26: the store keeps whole seconds); one read after its final message does not', async () => {
  const at = Date.UTC(2026, 10, 14, 3, 41, 48);
  // The store's whole seconds: read and updated in the same second.
  const sameSecond = {updatedAt: new Date(at).toISOString(), readAt: new Date(at).toISOString()};
  const fresh = harness({chat: {id: 'c1', title: 'Aux', trigger: {type: 'user'}, ...sameSecond, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}}});
  await fresh.alerts.completion(0, 'c1', {message: {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'one'}], timestamp: at + 700}});
  assert.deepEqual(shown(fresh), [['Aux.showNotification', 'Aux', 'one', 'success']]);
  const seen = harness({chat: {id: 'c1', title: 'Aux', trigger: {type: 'user'}, updatedAt: new Date(at + 2000).toISOString(), readAt: new Date(at + 2000).toISOString(),
    browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}}});
  await seen.alerts.completion(0, 'c1', {message: {role: 'assistant', stopReason: 'stop', content: [{type: 'text', text: 'one'}], timestamp: at + 700}});
  assert.deepEqual(seen.commands, []);
  assert.ok(seen.logs.some(line => /already-read/.test(line)));
});
