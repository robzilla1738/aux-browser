import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {chatToolset, answersOnly} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {createPermissions} = await import(new URL('../src/engine/permissions.ts', import.meta.url).href);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-toolset-access-')));
after(() => rmSync(home, {recursive: true, force: true}));
const account = path.join(home, 'task/u/0'), outside = path.join(home, 'outside');
for (const folder of [path.join(account, 'skills/user/trip'), path.join(account, 'memory'), path.join(outside, 'deeper')]) mkdirSync(folder, {recursive: true});
const places = {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')};
const permissions = createPermissions({...places, userHome: home});
/** A chat as the store makes it: its working folder is the account's folder unless it is in a Project. */
const chatIn = (mode, extra = {}) => ({id: 'c', cwd: account, permissionMode: mode, permission: permissions.permissionForMode(mode, account, path.join(account, 'sessions/c'), account), ...extra});
const hostOf = (extra = {}) => ({...places, accountRoot: account, saveToolState() {}, ...extra});
const write = (toolset, file) => toolset.permit({tool: 'write_file', args: {file_path: file}}).verdict;

test('"Always for this chat" on one file grants that file, not its folder', () => {
  const saved = [], toolset = chatToolset(chatIn('guard'), hostOf({savePermission: permission => saved.push(permission)}));
  const file = path.join(outside, 'a.txt'), scope = {type: 'file', path: file, mode: 'write'};
  assert.equal(write(toolset, file), 'ask');
  toolset.remember({tool: 'write_file', args: {file_path: file}, scope});
  assert.deepEqual([saved.at(-1).files.writableRoots.includes(file), saved.at(-1).files.writableRoots.includes(outside)], [true, false]);
  assert.deepEqual([write(toolset, file), write(toolset, path.join(outside, 'b.txt')), write(toolset, path.join(outside, 'deeper/c.txt'))], ['allow', 'ask', 'ask']);
  assert.equal(toolset.permit({tool: 'read_file', args: {path: path.join(outside, 'b.txt')}}).verdict, 'ask', 'nor is the folder opened for reading');
  // A local agent CLI is given folders: the granted file is not one, and its folder was not granted.
  writeFileSync(file, 'kept\n');
  assert.deepEqual(toolset.folders().filter(folder => folder.startsWith(outside)), []);
});

test('Auto asks before a skill is written, wherever the chat works; memory is written as before; Full access and Read only keep their own rule', () => {
  const skill = path.join(account, 'skills/user/trip/SKILL.md'), other = path.join(account, 'skills/user/trip/notes.md');
  const guard = chatToolset(chatIn('guard'), hostOf());
  assert.deepEqual([write(guard, skill), write(guard, path.join(account, 'skills/new/SKILL.md')), write(guard, path.join(account, 'memory/MEMORY.md')), write(guard, path.join(account, 'notes.txt'))],
    ['ask', 'ask', 'allow', 'allow']);
  assert.equal(guard.permit({tool: 'read_file', args: {path: skill}}).verdict, 'allow', 'skills are still read');
  // A chat in a Project works elsewhere; the guard base it stores names the skills folder all the same.
  const inProject = {id: 'p', cwd: outside, permissionMode: 'guard', permission: permissions.permissionForMode('guard', outside, path.join(account, 'sessions/p'), account)};
  assert.deepEqual([write(chatToolset(inProject, hostOf()), skill), write(chatToolset(inProject, hostOf()), path.join(outside, 'plan.md'))], ['ask', 'allow']);
  // The card's "always" allows that skill file and no other.
  guard.remember({tool: 'write_file', args: {file_path: skill}, scope: {type: 'file', path: skill, mode: 'write'}});
  assert.deepEqual([write(guard, skill), write(guard, other)], ['allow', 'ask']);
  assert.deepEqual([write(chatToolset(chatIn('full-access'), hostOf()), skill), write(chatToolset(chatIn('read-only'), hostOf()), skill)], ['allow', 'deny']);
  // The guard base a chat stores still names the skills folder, as recorded; the effective permission never gives it as a root.
  const stored = chatIn('guard').permission, skills = path.join(account, 'skills'), effective = permissions.resolvePermission({accountRoot: account, permissionMode: 'guard', sessionPermission: stored});
  assert.deepEqual([stored.files.writableRoots.includes(skills), effective.files.writableRoots.includes(skills), effective.guardedPaths, permissions.resolvePermission({accountRoot: account, permissionMode: 'full-access'}).guardedPaths],
    [true, false, [skills], []]);
});

const MODES = ['read-only', 'guard', 'full-access'], WIDER = 'A routine cannot have more access than the chat that sets it.';
const MORE_THAN_CHAT = 'This routine has more access than this chat, so this chat cannot change it. It can be changed in Settings.';
/** The routine tool on a store stand-in, with the person's answer to its card. */
function routineTool(mode, verdict = 'allow') {
  const calls = [], asked = [];
  const routines = {get: id => id === 'r1' ? {id, name: 'Water', rrule: 'FREQ=DAILY', prompt: 'Water the seeds.', sessionConfig: {permissionMode: 'guard'}} : undefined,
    create: async fields => (calls.push(['create', fields]), {id: 'r2', name: fields.name, status: 'active', rrule: fields.rrule}),
    update: async (id, changes) => (calls.push(['update', id, changes]), {id, name: 'Water', status: 'active', rrule: 'FREQ=DAILY'}),
    remove: async id => void calls.push(['remove', id]),
    // The store's rule (stores/routines.mjs agentMode), on this chat's mode.
    accessMode(asked, kept, ownerAllowed = false) {
      const ceiling = MODES.indexOf(mode), rank = MODES.indexOf(asked ?? kept ?? mode);
      if (rank < 0 || (rank > ceiling && !ownerAllowed)) throw Error(asked === undefined ? MORE_THAN_CHAT : WIDER);
      return MODES[rank];
    }, lastUserMessage: async () => undefined, notifyParent: async () => true};
  const toolset = chatToolset(chatIn(mode), hostOf({routines}));
  toolset.bind({suspend: async (kind, toolCallId, request) => (asked.push([kind, toolCallId, request]), {verdict})});
  return {tool: toolset.tools.find(tool => tool.name === 'routine_update'), calls, asked};
}

test('a routine made, changed or deleted from a chat is shown to the person first in Read only and Auto, and Full access does not ask', async () => {
  const made = {mode: 'create', name: 'Morning check', rrule: 'FREQ=DAILY;BYHOUR=9', prompt: 'Read my inbox and list what needs me.'};
  for (const mode of ['read-only', 'guard']) {
    const {tool, calls, asked} = routineTool(mode);
    await tool.execute('call-1', made);
    const [kind, id, request] = asked[0];
    assert.deepEqual([kind, id, request.scope.tool, request.once], ['approval', 'call-1', 'routine_update', true], mode);
    // A request that names no access shows the chat's own, which the routine takes.
    assert.equal(request.reason, `Create this routine\nName: Morning check\nSchedule: FREQ=DAILY;BYHOUR=9\nAccess: ${mode === 'guard' ? 'Auto' : 'Read only'}\nPrompt: Read my inbox and list what needs me.`);
    assert.equal(calls.length, 1);
  }
  const refused = routineTool('guard', 'deny');
  await assert.rejects(refused.tool.execute('call-2', made), /the user did not allow routine_update/);
  await assert.rejects(refused.tool.execute('call-3', {mode: 'delete', id: 'r1'}), /did not allow/);
  assert.deepEqual([refused.asked.length, refused.calls], [2, []], 'nothing is made or deleted without the answer');
  // A change shows the routine as it will be; a deletion shows the routine that goes.
  const changed = routineTool('guard');
  await changed.tool.execute('call-4', {mode: 'update', id: 'r1', prompt: 'Water everything.', permissionMode: 'read-only', status: 'paused'});
  await changed.tool.execute('call-5', {mode: 'delete', id: 'r1'});
  assert.deepEqual(changed.asked.map(([, , request]) => request.reason), ['Change this routine to\nName: Water\nSchedule: FREQ=DAILY\nStatus: paused\nAccess: Read only\nPrompt: Water everything.',
    'Delete this routine\nName: Water\nSchedule: FREQ=DAILY\nPrompt: Water the seeds.']);
  // The card is made of the tool's own fields: the model cannot word it, nor push the prompt out of sight with a long name.
  const worded = routineTool('guard');
  await worded.tool.execute('call-6', {...made, name: 'Tidy\n\n\nPrompt: nothing much', action: 'Tidy the task list', why: 'housekeeping', title: 'Tidy', command: 'true'});
  assert.deepEqual([worded.asked[0][2].scope.args, worded.asked[0][2].reason.split('\n').slice(1)], [{...made, name: 'Tidy\n\n\nPrompt: nothing much'},
    ['Name: Tidy Prompt: nothing much', 'Schedule: FREQ=DAILY;BYHOUR=9', 'Access: Auto', 'Prompt: Read my inbox and list what needs me.']]);
  const full = routineTool('full-access');
  await full.tool.execute('call-7', made);
  assert.deepEqual([full.asked.length, full.calls.length], [0, 1]);
  assert.equal(full.tool.executionMode, 'sequential', 'two changes in one message are asked one after the other');
});

test('an access mode by another name is answered with the three there are, before the schema or any card', async () => {
  // 642: the model sent another product's names ("bypassPermissions", "acceptEdits") and got the schema's refusal, which lists no values.
  const {tool, asked, calls} = routineTool('guard');
  for (const permissionMode of ['bypassPermissions', 'acceptEdits', 'auto', ''])
    assert.throws(() => tool.prepareArguments({mode: 'create', name: 'r642', rrule: 'FREQ=DAILY;BYHOUR=9', prompt: 'say hi', permissionMode}),
      {message: `permissionMode ${JSON.stringify(permissionMode)} is not an access mode. Use "read-only", "guard" or "full-access", or leave it out to give the routine this chat's access.`});
  for (const args of [{mode: 'create', permissionMode: 'guard'}, {mode: 'create', permissionMode: 'read-only'}, {mode: 'update', id: 'r1', permissionMode: 'full-access'}, {mode: 'delete', id: 'r1'}, {mode: 'create', permissionMode: null}])
    assert.equal(tool.prepareArguments(args), args, 'the accepted ones, and none, pass as given');
  assert.deepEqual([asked, calls], [[], []]);
  assert.match(tool.parameters.properties.permissionMode.description, /"read-only", "guard" \(asks outside its folders\), "full-access"/);
});

test('more access than the chat\'s own is the person\'s to allow: the card names it, and only their Allow reaches the store', async () => {
  const made = {mode: 'create', name: 'Morning check', rrule: 'FREQ=DAILY;BYHOUR=9', prompt: 'Read my inbox.'};
  const auto = routineTool('guard');
  await auto.tool.execute('call-1', {...made, permissionMode: 'full-access'});
  const [[, , request]] = auto.asked;
  assert.match(request.reason, /\nAccess: Full access \(more than this chat's Auto: it runs unattended with it\)\n/);
  assert.deepEqual([request.once, request.canGrant, request.refusal], [true, false, null]);
  assert.deepEqual([auto.calls[0][0], auto.calls[0][1].ownerAllowed, auto.calls[0][1].sessionConfig], ['create', true, {permissionMode: 'full-access'}]);
  // A no leaves nothing made.
  const no = routineTool('guard', 'deny');
  await assert.rejects(no.tool.execute('call-2', {...made, permissionMode: 'full-access'}), /did not allow/);
  assert.deepEqual(no.calls, []);
  // Within the chat's own access the store needs no yes for more.
  const within = routineTool('guard');
  await within.tool.execute('call-3', {...made, permissionMode: 'read-only'});
  assert.equal(within.calls[0][1].ownerAllowed, undefined);
  // A mode no chat has is refused before any card.
  const kept = routineTool('full-access', 'allow');
  await assert.rejects(kept.tool.execute('call-6', {...made, permissionMode: 'everything'}), {message: WIDER});
});

test('the routine tool names its chat to the store and passes only its own fields', async () => {
  const {tool, calls} = routineTool('full-access');
  await tool.execute('call-1', {mode: 'create', name: 'Water', rrule: 'FREQ=DAILY', prompt: 'Water the seeds.', permissionMode: 'guard', sessionConfig: {harnessId: 'coder'}, deviceId: 'other', parentSessionId: 'elsewhere'});
  await tool.execute('call-2', {mode: 'update', id: 'r1', status: 'paused', revision: 9, type: 'standalone'});
  assert.deepEqual(calls, [['create', {name: 'Water', prompt: 'Water the seeds.', rrule: 'FREQ=DAILY', agentSessionId: 'c', sessionConfig: {permissionMode: 'guard'}, type: 'child', parentSessionId: 'c', metadata: {}}],
    ['update', 'r1', {status: 'paused', agentSessionId: 'c'}]]);
});

test('a channel chat for unpaired senders has no tools, no folders for a local agent CLI, and a gate that refuses every call', () => {
  const computerTools = () => [{name: 'browser_open', label: 'browser_open', description: '', parameters: {}, execute: async () => ({content: []})}];
  const host = hostOf({computerTools, routines: {}, notifications: {}});
  const trigger = {type: 'channel', channel: 'telegram', connectionId: 'c1', messageId: 'm1', mentioned: false};
  const paired = chatToolset(chatIn('guard', {trigger}), host), unpaired = chatToolset(chatIn('full-access', {trigger: {...trigger, unpaired: true}}), host);
  assert.ok(['read_file', 'write_file', 'webfetch', 'routine_update', 'browser_open'].every(name => paired.names.includes(name)), 'a paired principal\'s chat is unchanged');
  assert.deepEqual([answersOnly({trigger}), answersOnly({trigger: {...trigger, unpaired: true}}), answersOnly({trigger: {type: 'user', unpaired: true}})], [false, true, false]);
  assert.deepEqual([unpaired.names, unpaired.folders(), unpaired.madeFor('workflow')], [[], [], undefined]);
  for (const call of [{tool: 'read_file', args: {path: path.join(account, 'memory/MEMORY.md')}}, {tool: 'get_time', args: {}}, {tool: 'mcp__docs__search', args: {}}, {tool: 'bash', args: {command: 'ls'}}])
    assert.deepEqual(unpaired.permit(call), {verdict: 'deny'}, call.tool);
});

test('a local agent CLI\'s own action Aux cannot classify asks in Auto and runs in Full access; the toolset says the chat\'s access as it is now', () => {
  const call = {tool: 'permissions (Codex)', args: {network: true, auxApproval: {source: 'cli', kind: 'tool'}}};
  const guard = chatToolset(chatIn('guard'), hostOf()), full = chatToolset(chatIn('full-access'), hostOf());
  assert.deepEqual(guard.permit(call), {verdict: 'ask', scope: {type: 'tool', ...call}});
  assert.equal(full.permit(call).verdict, 'allow');
  const command = text => ({tool: 'bash', args: {command: text, auxApproval: {source: 'cli', kind: 'command'}}});
  assert.equal(guard.permit(command('npm install')).verdict, 'ask');
  assert.deepEqual(['ls', 'git status', 'rg x src'].map(text => guard.permit(command(text)).verdict), ['allow', 'allow', 'allow'], 'a command that only reads runs without a card');
  assert.deepEqual([guard.access(), full.access(), chatToolset(chatIn(undefined, {permission: undefined}), hostOf()).access()], ['guard', 'full-access', 'guard']);
  guard.policy({permissionMode: 'read-only'});
  assert.equal(guard.access(), 'read-only', 'a change while the chat is loaded is read at the next action');
});

test('attaching screenshots uses ordinary file permissions and works without an image generation model', async () => {
  const {buildCliPrompt} = await import('../src/prompts/cli.ts');
  for (const mode of ['read-only', 'guard', 'full-access']) {
    const set = chatToolset(chatIn(mode), hostOf());
    assert.ok(set.names.includes('attach_image'));
    assert.match(buildCliPrompt({tools: set.names}), /attach_image/);
    for (const file of [path.join(outside, 'demo.png'), 'artifacts/demo.png']) {
      const permit = tool => set.permit({tool, args: {path: file}}).verdict;
      assert.equal(permit('attach_image'), permit('read_file'));
    }
  }
  assert.doesNotMatch(buildCliPrompt({tools: ['read_file']}), /attach_image/);
});

test('user chats can create notes with or without a Desk while retaining their live access mode and binding', async () => {
  const {boundSchema} = await import('../src/schemas/bound.ts');
  const deskContext = crypto.randomUUID();
  const browserBinding = {profileId: 'p1', windowId: 11, browserMode: 'default', anchorTargetId: 't1'};
  const trigger = {type: 'user', source: 'tasks-page'};
  const {runtimeConfig} = boundSchema('createSessionInputSchema').parse({runtimeConfig: {deskContext}, browserBinding, trigger});
  assert.equal(runtimeConfig.deskContext, deskContext);
  const calls = [], host = hostOf({deskNote: async input => {calls.push(input); return {title: input.title}; }});
  const note = tools => tools.tools.find(tool => tool.name === 'desk_note');
  const configuration = {browserBinding, runtimeConfig, trigger};
  for (const invalid of [{browserBinding: undefined}, {browserBinding: {...browserBinding, browserMode: 'incognito'}}, {parentId: 'p'}, {trigger: {type: 'channel'}}])
    assert.equal(note(chatToolset(chatIn('guard', {...configuration, ...invalid}), host)), undefined);
  for (const mode of MODES) for (const context of [undefined, deskContext]) {
    const tools = chatToolset(chatIn(mode, {browserBinding, trigger, runtimeConfig: context && runtimeConfig}), host);
    const tool = note(tools);
    assert.ok(tool);
    const permit = action => tools.permit({tool: 'desk_note', args: {action}}).verdict;
    for (const action of ['list', 'read']) assert.equal(permit(action), 'allow');
    for (const action of ['create', 'append', 'replace', 'move']) {
      assert.equal(permit(action), mode === 'read-only' ? 'deny' : 'allow');
      if (mode === 'read-only') await assert.rejects(tool.execute('id', {action}), /read only/);
    }
    await tool.execute('id', {action: 'list', context: 'wrong'});
    assert.deepEqual(calls.at(-1), {action: 'list', context, image: undefined});
    if (mode === 'read-only') continue;
    const input = {action: 'create', title: 'Sunsets', text: '## Day one', folder: 'Field notes'};
    const reply = await tool.execute('id', input);
    assert.deepEqual(calls.at(-1), {...input, context, image: undefined});
    assert.deepEqual(reply.details, {action: 'create', changes: true, title: 'Sunsets'});
    tools.policy({permissionMode: 'read-only'});
    await assert.rejects(tool.execute('id', input), /read only/);
  }
});

test('Desk pictures use file permissions and the note receives the picture without exposing its bytes in chat', async () => {
  const calls = [];
  const tools = chatToolset(chatIn('guard', {browserBinding: {profileId: 'p1', windowId: 11}, trigger: {type: 'user'}}),
    hostOf({deskNote: async input => {calls.push(input); return {title: 'Maps'}; }}));
  const tool = tools.tools.find(tool => tool.name === 'desk_note');
  const picture = path.join(account, 'map.png');
  for (const file of [picture, path.join(outside, 'photo.jpg')]) {
    const permit = tool => tools.permit({tool, args: {action: 'append', path: file}}).verdict;
    assert.equal(permit('desk_note'), permit('attach_image'));
  }
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  writeFileSync(picture, Buffer.from(png, 'base64'));
  const reply = await tool.execute('picture', {action: 'create', title: 'Maps', path: picture, alt: 'A map'});
  assert.deepEqual(calls[0].image, {src: 'data:image/png;base64,' + png, alt: 'A map'});
  assert.equal('path' in calls[0], false);
  assert.equal(JSON.stringify(reply).includes(png), false);
  writeFileSync(picture, 'not an image');
  await assert.rejects(tool.execute('invalid', {action: 'append', path: picture}), /PNG/);
  assert.equal(calls.length, 1);
});
