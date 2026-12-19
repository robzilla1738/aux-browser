import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadableSource} from './wiring-names.mjs';
import {startTestDaemon, tempHome} from './helpers.mjs';

loadableSource();
const {promptScans, chatSkills, BRIEFING_PAGES, CONTEXT_FILE_CAP} = await import('../src/prompts/scans.ts');

const put = (file, text) => {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, text);
};
const skill = (name, description, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nDo the ${name} task.\n`;
const LONG = `# Me\n\n${'A fact about the user. '.repeat(400)}`;
function shapeHome(taskRoot) {
  put(path.join(taskRoot, 'AGENTS.md'), 'Answer in plain English.\n');
  put(path.join(taskRoot, 'SOUL.md'), 'Calm and direct.\n');
  put(path.join(taskRoot, 'skills/builtin/summarize/SKILL.md'), skill('summarize', 'Summarize a long page'));
  put(path.join(taskRoot, 'skills/builtin/password-manager/SKILL.md'), skill('password-manager', 'Fill passwords'));
  put(path.join(taskRoot, 'skills/builtin/apple-passwords/SKILL.md'), skill('apple-passwords', 'Apple Passwords'));
  put(path.join(taskRoot, 'skills/builtin/1password/SKILL.md'), skill('1password', 'Use 1Password'));
  put(path.join(taskRoot, 'skills/builtin/imessage/SKILL.md'), skill('imessage', 'Read iMessage'));
  put(path.join(taskRoot, 'skills/user/trip-planner/SKILL.md'), skill('trip-planner', 'Plan a trip'));
  put(path.join(taskRoot, 'skills/builtin/off/SKILL.md'), skill('off', 'A disabled one', 'disabled: true\n'));
  put(path.join(taskRoot, 'skills/user/code-review/SKILL.md'), skill('code-review', 'Review a change', 'agents: [aux-code]\n'));
  put(path.join(taskRoot, 'memory/USER.md'), '# User\n\nAlex, in Central time.\n');
  put(path.join(taskRoot, 'memory/MEMORY.md'), LONG);
  put(path.join(taskRoot, 'memory/spaces/work-1a2b3c4d/USER.md'), '# User at work\n\nBuilds Aux.\n');
}
const scanHome = tempHome('aux-prompt-scans-'), taskRoot = path.join(scanHome.home, 'task/u/0'), project = path.join(scanHome.home, 'project');
after(() => scanHome.remove());
shapeHome(taskRoot);
put(path.join(project, '.agents/skills/deploy/SKILL.md'), skill('deploy', 'Deploy this project'));
put(path.join(project, '.agents/skills/summarize/SKILL.md'), skill('summarize', 'The Project\'s own summary'));
put(path.join(project, 'AGENTS.md'), 'Use pnpm here.\n');
put(path.join(project, 'MEMORY.md'), '# Project notes\n\nThe API is at /v2.\n');
const HOME_SCOPE = {prefix: '', name: 'Personal', home: true};
const inputs = (extra = {}) => ({taskRoot, incognito: false, setup: false, setting: () => undefined, scope: async () => HOME_SCOPE, ...extra});

test('the account\'s files: SOUL.md and AGENTS.md named, AGENTS.md quoted', async () => {
  const {account} = await promptScans(inputs());
  assert.equal(account.characterPath, path.join(taskRoot, 'SOUL.md'));
  assert.equal(account.instructionsPath, path.join(taskRoot, 'AGENTS.md'));
  assert.equal(account.instructions, 'Answer in plain English.');
});

test('the skills: one per name, the Project\'s after the account\'s, the denied and disabled ones left out', async () => {
  const names = skills => skills.map(entry => entry.name);
  assert.deepEqual(names(await chatSkills(inputs())), ['1password', 'imessage', 'summarize', 'trip-planner']);
  const withProject = await chatSkills(inputs({projectFolder: project}));
  assert.deepEqual(names(withProject), ['1password', 'deploy', 'imessage', 'summarize', 'trip-planner']);
  assert.equal(withProject.find(entry => entry.name === 'summarize').path, path.join(project, '.agents/skills/summarize/SKILL.md'), 'the Project\'s summarize wins');
  const managed = await chatSkills(inputs({setting: key => key === 'externalPasswordManagers' ? [{connectionId: 'c', provider: '1password'}] : undefined}));
  assert.equal(managed[0].name, '1password');
  assert.deepEqual(names(await chatSkills(inputs({incognito: true}))), ['1password', 'imessage', 'summarize', 'trip-planner']);
});

test('memory: the Space\'s folder and its briefing pages, whole, a private chat\'s too; none for setup or an unknown Space', async () => {
  const {memory} = await promptScans(inputs());
  assert.equal(memory.dir, path.join(taskRoot, 'memory'));
  assert.equal(memory.space, 'Personal', 'named: the user has another Space');
  assert.deepEqual(memory.briefings.map(page => path.basename(page.path)), BRIEFING_PAGES);
  assert.equal(memory.briefings[1].text, LONG.trim(), 'quoted whole (no briefing budget)');
  const work = (await promptScans(inputs({scope: async () => ({prefix: 'spaces/work-1a2b3c4d/', name: 'Work', home: false})}))).memory;
  assert.deepEqual([work.dir, work.space, work.briefings.map(page => page.text)], [path.join(taskRoot, 'memory/spaces/work-1a2b3c4d/'), 'Work', ['# User at work\n\nBuilds Aux.']]);
  assert.deepEqual((await promptScans(inputs({incognito: true}))).memory?.briefings.map(page => path.basename(page.path)), BRIEFING_PAGES, 'a private chat reads memory');
  for (const extra of [{setup: true}, {scope: async () => ({prefix: 'spaces/.unknown/', closed: true})}]) assert.equal((await promptScans(inputs(extra))).memory, undefined);
});

test('the Project\'s AGENTS.md and MEMORY.md: whole and trimmed; an empty MEMORY.md only named; its memory for a private chat too', async () => {
  const {project: own} = await promptScans(inputs({projectFolder: project}));
  assert.deepEqual(own, {instructionsPath: path.join(project, 'AGENTS.md'), instructions: 'Use pnpm here.', memoryPath: path.join(project, 'MEMORY.md'), memory: '# Project notes\n\nThe API is at /v2.'});
  const empty = path.join(scanHome.home, 'empty-project');
  put(path.join(empty, 'MEMORY.md'), '\n');
  assert.deepEqual((await promptScans(inputs({projectFolder: empty}))).project, {memoryPath: path.join(empty, 'MEMORY.md')});
  assert.deepEqual((await promptScans(inputs({projectFolder: project, incognito: true}))).project, own);
});

test('a file past the cap is cut with a note naming it; a real page is never cut', async () => {
  const {quotedFile} = await import('../src/prompts/scans.ts');
  const huge = 'x'.repeat(CONTEXT_FILE_CAP + 10);
  assert.ok(quotedFile('/m/MEMORY.md', huge).endsWith('[… cut here; the rest is in /m/MEMORY.md]'));
  assert.equal(quotedFile('/m/MEMORY.md', LONG), LONG.trim());
});

// Each chat kind's prompt, built by the agent server (src) on a test daemon whose home is shaped like his.
const server = await startTestDaemon();
after(() => server.close());
const {daemon} = server.running, bindings = await (await server.running.api()).bindings();
const home = daemon.data.paths.accountTaskRoot(0), projectFolder = path.join(server.home, 'work-project');
shapeHome(home);
put(path.join(projectFolder, '.agents/skills/deploy/SKILL.md'), skill('deploy', 'Deploy this project'));
put(path.join(projectFolder, 'AGENTS.md'), 'Use pnpm here.\n');
put(path.join(projectFolder, 'MEMORY.md'), '# Project notes\n\nThe API is at /v2.\n');
const [{agentServer}, {chats}, {createProjectStore}] = await Promise.all([import('../src/namespaces/agent-server.ts'), import('../src/namespaces/chat-stores.ts'), import('../src/aux-modules.ts')]);
const agents = await agentServer(daemon, bindings), store = chats(daemon, bindings);
const madeProject = await createProjectStore(bindings).create(0, {id: 'work-project', name: 'Work project', workspacePath: projectFolder});
/** The chat's prompt as the engine builds and stores it (the load goes on to the model, which a test home has none of). */
async function promptOf(fields) {
  const chat = store.insert(0, {title: 'Chat', ...fields});
  await agents.prewarm(0, chat.id).catch(() => undefined);
  return store.get(0, chat.id).systemPrompt;
}
const page = await promptOf({trigger: {type: 'user', source: 'sidepanel'}});

/** The sections the spec names for a kind (prompts.md, "The harnesses"; tier 2 is the user's files). */
const SECTIONS = {
  instructions: ["## The user's instructions", 'Answer in plain English.', path.join(home, 'AGENTS.md')],
  character: [path.join(home, 'SOUL.md')],
  skills: ['## Skills', 'summarize: Summarize a long page', 'trip-planner: Plan a trip'],
  memory: ['## Memory', `<memory path="${path.join(home, 'memory', 'USER.md')}">`, 'Alex, in Central time.', `<memory path="${path.join(home, 'memory', 'MEMORY.md')}">`],
};
const missing = (prompt, ...kinds) => kinds.flatMap(kind => SECTIONS[kind].filter(text => !prompt.includes(text)).map(text => `${kind}: ${text}`));

test('a page chat\'s prompt has the user\'s instructions, character, skills and memory briefings', () => {
  assert.deepEqual(missing(page, 'instructions', 'character', 'skills', 'memory'), []);
  for (const denied of ['password-manager', 'apple-passwords']) assert.ok(!page.includes(`- ${denied}:`), denied);
});

test('a CLI chat, a routine run, a Project chat and a sub-agent have them too; the Project\'s skills join a Project chat\'s', async () => {
  // The CLI chat carries its Space pin. The test home has no connected browser to resolve it.
  const homeSpace = 'aaaa1111-0000-4000-8000-000000000001';
  const {memoryCuration} = await import('../src/memory/curation.ts');
  await (await memoryCuration(daemon, bindings)).saveState(home, {aux: {spaces: {home: homeSpace, folders: {}, names: {}, profiles: {}}}});
  const cli = await promptOf({trigger: {type: 'user', source: 'cli'}, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 1}, toolState: {memory: {space: homeSpace}}});
  const routine = await promptOf({trigger: {type: 'routine', title: 'Morning check'}});
  const inProject = await promptOf({trigger: {type: 'user', source: 'sidepanel'}, projectId: madeProject.id});
  const parent = store.insert(0, {title: 'Parent', trigger: {type: 'user', source: 'sidepanel'}});
  const child = await promptOf({trigger: {type: 'subagent', profile: 'default'}, parentId: parent.id});
  assert.deepEqual({cli: missing(cli, 'instructions', 'skills', 'memory'), routine: missing(routine, 'instructions', 'skills', 'memory'),
    project: missing(inProject, 'instructions', 'skills', 'memory'), child: missing(child, 'instructions', 'skills', 'memory')}, {cli: [], routine: [], project: [], child: []});
  assert.ok(inProject.includes('deploy: Deploy this project') && !page.includes('deploy: Deploy this project'));
  // The Project's own files: its AGENTS.md after the user's instructions, its MEMORY.md after the briefings.
  const at = text => inProject.indexOf(text);
  assert.ok(at('Answer in plain English.') < at('Use pnpm here.') && at('Use pnpm here.') < at('## Skills'), 'after the user\'s instructions');
  assert.ok(at(`<memory path="${path.join(home, 'memory', 'MEMORY.md')}">`) < at(`<memory path="${path.join(projectFolder, 'MEMORY.md')}">`), 'after the briefings');
  assert.ok(!page.includes('Use pnpm here.'));
});

test('Aux Code has the user\'s instructions without the character file, its own skills and memory', async () => {
  const coder = await promptOf({harnessId: 'coder', cwd: projectFolder, trigger: {type: 'user', source: 'sidepanel'}});
  assert.deepEqual(missing(coder, 'instructions', 'memory'), []);
  assert.ok(!coder.includes(path.join(home, 'SOUL.md')), 'no character file for Aux Code');
  assert.ok(coder.includes('## Skills') && coder.includes('code-review: Review a change') && !coder.includes('trip-planner: Plan a trip'));
  assert.ok(!page.includes('code-review: Review a change'));
});

test('the setup conversation has no memory and no memory briefings; a private chat has them, and is told nothing from it is kept', async () => {
  const setup = await promptOf({trigger: {type: 'onboarding'}});
  assert.ok(!setup.includes('## Memory') && !setup.includes('<memory path='));
  assert.ok(!setup.includes(path.join(home, 'memory')), 'nor its folder, in Folder access or anywhere (5.2)');
  assert.ok(setup.includes('## Skills'), 'skills stay');
  const private_ = await promptOf({incognito: true, trigger: {type: 'user', source: 'sidepanel'}});
  assert.ok(private_.includes('## Memory') && private_.includes('<memory path='), 'a private chat reads memory');
  assert.match(private_, /This chat is private: nothing from it is kept unless the user asks you to remember something/);
  assert.match(private_, /Private: nothing from this chat is kept or synced\./);
});

test('Folder access names the folders the chat may read and write, and a change to them rebuilds the cached prompt', async () => {
  const section = prompt => prompt.slice(prompt.indexOf('## Folder access')).split('\n## ')[0];
  // The skills folder is not a root of its own: a skill is written with a card (toolset-access.test.mjs).
  assert.ok(section(page).includes(`\`${path.join(home, 'memory')}\``) && !section(page).includes(`\`${path.join(home, 'skills')}\``), section(page));
  const chat = store.insert(0, {title: 'Access', trigger: {type: 'user', source: 'sidepanel'}, permissionMode: 'guard'});
  await agents.prewarm(0, chat.id).catch(() => undefined);
  const extra = path.join(server.home, 'shared-folder');
  assert.ok(!section(store.get(0, chat.id).systemPrompt).includes(extra));
  store.update(0, chat.id, {permission: {files: {readableRoots: [extra], writableRoots: [extra]}}});
  await agents.prewarm(0, chat.id).catch(() => undefined);
  assert.ok(section(store.get(0, chat.id).systemPrompt).includes(`\`${extra}\``), 'rebuilt with the new folder');
});

test('the prompt format is in the agent stamp, so an update rebuilds every cached agent prompt', async () => {
  const {agentStamp, PROMPT_FORMAT} = await import('../src/agent/identity.ts');
  assert.ok(PROMPT_FORMAT >= 2);
  assert.notEqual(agentStamp(1, 'soul', 'agents'), agentStamp(1, 'soul', 'agents', PROMPT_FORMAT - 1), 'a stamp recorded by the earlier format no longer matches');
});

test('attached tabs ride in the message\'s attachment note: the first message\'s first tab is the one the panel opened beside', async () => {
  const {AUX_CONVERSION} = await import('../src/prompts/conversion.ts');
  const tabs = [{type: 'tab', name: 'Flights', url: 'https://example.com/flights', targetId: 'T1'}, {type: 'tab', name: 'Hotels', url: 'https://example.com/hotels', targetId: 'T2'}];
  const first = AUX_CONVERSION.attachmentNote(tabs, true).split('\n'), later = AUX_CONVERSION.attachmentNote(tabs, false).split('\n');
  assert.match(first[0], /^The user opened you beside the tab "Flights" \("https:\/\/example\.com\/flights"\).*attachBrowserTab\("T1"\)/);
  assert.match(first[1], /^Attached tab: "Hotels".*attachBrowserTab\("T2"\)/);
  assert.ok(later.every(line => line.startsWith('Attached tab:')), 'not the first message: no side panel tab');
});

test('a tab attached in the side panel, the main chat or the mini popup reaches the model as the tab the user means, for an API model and a CLI alike (2026-11-29: the chat\'s default text set sent an empty message and the model said nothing was attached)', async () => {
  const {convertToLlm} = await import('../src/engine/convert.ts');
  const {buildPrompt} = await import('../src/provider-cli/aux-daemon.mjs');
  const tab = {id: 'followed-tab', type: 'tab', targetId: 'T1', name: 'X. It’s what’s happening / X', url: 'https://x.com/', documentCapability: 'c'};
  const rows = [{role: 'user-message-metadata', attachments: [tab], timestamp: 1}, {role: 'user', content: 'what is this?', timestamp: 2}];
  for (const textSet of [undefined, 'supplied', 'aux']) {
    const sent = convertToLlm(rows, {model: {id: 'm', provider: 'p', api: 'aux-provider-cli'}, ...textSet ? {textSet} : {}});
    const note = JSON.stringify(sent[0].content);
    assert.match(note, /The user opened you beside the tab \\"X\. It’s what’s happening \/ X\\" \(\\"https:\/\/x\.com\/\\"\).*Read it before you answer about it.*attachBrowserTab\(\\"T1\\"\)/, String(textSet));
    assert.match(buildPrompt({messages: sent}, {window: 200_000}), /beside the tab "X\. It’s what’s happening \/ X"[^]*Reply to the latest message:\n\nwhat is this\?$/);
  }
  // A later message's tab is an attached tab.
  const later = convertToLlm([{role: 'user', content: 'hi', timestamp: 0}, ...rows], {model: {id: 'm', provider: 'p', api: 'x'}});
  assert.match(JSON.stringify(later[1].content), /Attached tab: \\"X\. It’s/);
});

test('what the user attached reaches every model whole: full paths, a selection\'s page, an area\'s picture, a chosen skill\'s SKILL.md, a stopped request\'s images, and no empty note', async () => {
  const {convertToLlm} = await import('../src/engine/convert.ts');
  const {attachmentImages} = await import('../src/engine/attachment-images.ts');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF7sAAAAASUVORK5CYII=';
  const model = {id: 'm', provider: 'p', api: 'aux-provider-cli', input: ['text', 'image']};
  const file = {id: 'f', type: 'file', name: 'notes.pdf', path: './attachments/notes.pdf'};
  const area = {id: 'a', type: 'selection', selectionKind: 'region', sourceKind: 'region', text: 'Q3 revenue 4.2M', elementSummary: 'a chart', title: 'Dashboard', url: 'https://dash.test/', targetId: 'T7', previewImage: `data:image/png;base64,${png}`};
  const words = {id: 's', type: 'selection', selectionKind: 'text', sourceKind: 'document', text: 'The fence is 6 ft', title: 'Shed guide', url: 'https://shed.test/'};
  const skill = {id: 'skill:pdf', type: 'skill', name: 'pdf', skillPath: 'builtin/pdf'};
  const rows = [{role: 'user', content: 'hi', timestamp: 0}, {role: 'user-message-metadata', attachments: [file, area, words, skill], timestamp: 1}, {role: 'user', content: 'Explain these.', timestamp: 2}];
  for (const textSet of [undefined, 'aux']) {
    const images = await attachmentImages(rows, '/chat');
    const sent = convertToLlm(rows, {model, ...textSet ? {textSet} : {}, attachmentImages: images, attachmentFolder: '/Users/me/Aux/chat', skillFile: () => '/Users/me/Aux/skills/builtin/pdf/SKILL.md'});
    const all = JSON.stringify(sent);
    assert.match(all, /\/Users\/me\/Aux\/chat\/attachments\/notes\.pdf/, `${textSet}: a file by its full path`);
    assert.doesNotMatch(all, /\.\/attachments\//);
    assert.match(all, /Dashboard[^]*dash\.test[^]*attachBrowserTab\(\\"T7\\"\)/, `${textSet}: an area names its page`);
    assert.match(all, /a chart/);
    assert.match(all, /Shed guide[^]*shed\.test[^]*The fence is 6 ft|The fence is 6 ft[^]*Shed guide[^]*shed\.test/, `${textSet}: a text selection keeps its page`);
    assert.match(all, /\/Users\/me\/Aux\/skills\/builtin\/pdf\/SKILL\.md/, `${textSet}: the skill by its SKILL.md`);
    const last = sent.findLast(row => row.role === 'user');
    assert.ok(last.content.some(part => part.type === 'image' && part.data === png), `${textSet}: the area as a picture`);
  }
  // Nothing attached says nothing.
  assert.deepEqual(convertToLlm([{role: 'user-message-metadata', attachments: [], timestamp: 1}, {role: 'user', content: 'hi', timestamp: 2}], {model}).map(row => row.content), ['hi']);
  // A stopped request's images go with the request that replaced it.
  const stopped = [{role: 'user', content: [{type: 'text', text: 'Look at this'}, {type: 'image', data: png, mimeType: 'image/png'}], timestamp: 1},
    {role: 'user', content: 'Actually, crop it', metadata: {interruptSteer: true}, timestamp: 2}];
  const replaced = convertToLlm(stopped, {model}).findLast(row => row.role === 'user');
  assert.ok(Array.isArray(replaced.content) && replaced.content.some(part => part.type === 'image' && part.data === png));
});

test('a selection names the tab it came from (sourceTab) with its attach call; a tab the browser would not reference is context only, never an attach call', async () => {
  const {convertToLlm} = await import('../src/engine/convert.ts');
  const model = {id: 'm', provider: 'p', api: 'x'};
  const selection = {id: 's', type: 'selection', selectionKind: 'text', sourceKind: 'document', text: 'Ship by Friday',
    sourceTab: {tabId: 4, targetId: 'T4', name: 'Roadmap', url: 'https://road.test/', documentCapability: 'c4'}};
  const unreachable = {id: 'u', type: 'tab', name: 'Bank', url: 'https://bank.test/', unreachable: true};
  for (const textSet of [undefined, 'aux']) {
    const sent = JSON.stringify(convertToLlm([{role: 'user', content: 'hi', timestamp: 0}, {role: 'user-message-metadata', attachments: [selection, unreachable], timestamp: 1}, {role: 'user', content: 'Go', timestamp: 2}], {model, ...textSet ? {textSet} : {}}));
    assert.match(sent, /Roadmap[^]*road\.test[^]*attachBrowserTab\(\\"T4\\"\)/, `${textSet}: the selection's page`);
    assert.match(sent, /Bank[^]*bank\.test[^]*can't be attached, so open its address with openTab/, `${textSet}: the unreachable tab as context`);
    assert.doesNotMatch(sent, /c4/, 'no capability reaches the model');
    assert.equal((sent.match(/attachBrowserTab/g) ?? []).length, 1, `${textSet}: no attach call for the unreachable tab`);
  }
});

test('a CLI is sent the user\'s images it has not seen, the latest message\'s and earlier ones, each named in the history', async () => {
  const {handoff, MAX_CLI_IMAGES} = await import('../src/provider-cli/handoff.mjs');
  const image = data => ({type: 'image', data, mimeType: 'image/png'});
  const messages = [{role: 'user', content: [{type: 'text', text: 'First photo'}, image('A')]}, {role: 'assistant', content: [{type: 'text', text: 'Nice.'}]},
    {role: 'user', content: [{type: 'text', text: 'Compare with this'}, image('B')]}];
  const sent = handoff(messages, {window: 200_000, attached: true});
  assert.deepEqual(sent.images.map(one => one.data), ['A', 'B']);
  assert.match(sent.prompt, /First photo\n\[image 1 of the images sent with this message\]/);
  assert.doesNotMatch(sent.prompt, /image omitted/);
  assert.deepEqual(handoff(messages, {window: 200_000, attached: true, since: 2}).images.map(one => one.data), ['B'], 'a kept session gets only the new ones');
  assert.match(handoff(messages, {window: 200_000}).prompt, /image omitted/, 'a model that reads no images is told');
  const many = Array.from({length: MAX_CLI_IMAGES + 3}, (_, at) => ({role: 'user', content: [image(String(at))]}));
  assert.equal(handoff(many, {window: 2_000_000, attached: true}).images.length, MAX_CLI_IMAGES);
});

test('the browse module: Browsing takes its refs and reports; the security check names the captcha skill only when the chat has it', async () => {
  const prompts = await import('../src/prompts/index.ts');
  for (const line of [...prompts.BROWSE_REFS, prompts.BROWSE_FRAMES, ...prompts.BROWSE_REPORTS, prompts.securityCheckLine(false)]) assert.ok(page.includes(line), line.slice(0, 60));
  assert.ok(prompts.toolText('repl', {repl: {browseModule: true}}).description.includes('`page.frameLocator(selector)`'), 'the repl text names the frames');
  assert.ok(!page.includes('`captcha` global'));
  put(path.join(home, 'skills/builtin/captcha-solver/SKILL.md'), skill('captcha-solver', 'Solve a captcha'));
  const {Skills} = await import('../src/skills/skills.ts');
  Skills.clearSharedCache();
  const withSkill = await promptOf({trigger: {type: 'user', source: 'sidepanel'}});
  assert.ok(withSkill.includes(prompts.securityCheckLine(true)), 'read the captcha-solver skill, then handoff()');
});

// Every global the repl tool's text names is one the REPL has: a real step in a REPL session prints each one's type.
test('the repl text and the Browsing section name no global the REPL lacks', async () => {
  const {toolText} = await import('../src/prompts/tools.ts'), {createReplSession} = await import('../src/repl/session.ts');
  // The repl tool's text, and the Browsing section of a chat's prompt.
  const text = `${toolText('repl', {repl: {browseModule: true}}).description}\n${page.slice(page.indexOf('## Browsing')).split('\n## ')[0]}`;
  // Named as absent ("no `window`, `document`, `setTimeout`"), or a value a step makes rather than a global.
  const notGlobals = new Set(['window', 'document', 'setTimeout', 'import', 'result', 'locator']);
  // A global is what the text calls or reads a member of (`snapshot(…)`, `webmcp.list(…)`); a bare name is an option or a field.
  const named = [...new Set([...text.matchAll(/`([A-Za-z_$][\w$]*)(?=[.(])/g)].map(match => match[1]))].filter(name => !notGlobals.has(name));
  const session = await createReplSession({});
  try {
    const {content} = await session.run(`console.log(JSON.stringify({${named.map(name => `${name}: typeof ${name}`).join(', ')}}))`);
    const types = JSON.parse(content.map(part => part.text ?? '').join('\n').split('\n').find(line => line.startsWith('{')));
    assert.deepEqual(Object.entries(types).filter(([, type]) => type === 'undefined').map(([name]) => name), []);
    assert.ok(['snapshot', 'webmcp', 'preview', 'annotatedScreenshot', 'attachActiveBrowserTab', 'installPageScript'].every(name => named.includes(name)), named.join(', '));
  } finally {
    await session.dispose();
  }
});

test('an Aux Code prompt from an earlier format is rebuilt once at its load, then stays', async () => {
  const old = 'You are Aux Code, the coding agent of the user\'s Aux browser, at work in a project folder on their Mac. (built before 579)';
  const chat = store.insert(0, {title: 'Coder', harnessId: 'coder', cwd: projectFolder, trigger: {type: 'user', source: 'sidepanel'}, systemPrompt: old});
  await agents.prewarm(0, chat.id).catch(() => undefined);
  const rebuilt = store.get(0, chat.id).systemPrompt;
  assert.ok(rebuilt !== old && rebuilt.includes('## Skills') && rebuilt.includes('Answer in plain English.'), 'rebuilt with the scans');
  // Kept as stored from now on: the next load uses it as it is, however long after.
  store.update(0, chat.id, {systemPrompt: `${rebuilt}\n(kept)`});
  await agents.prewarm(0, chat.id).catch(() => undefined);
  assert.equal(store.get(0, chat.id).systemPrompt, `${rebuilt}\n(kept)`);
});
