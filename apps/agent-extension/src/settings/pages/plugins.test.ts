// Skills and MCPs: the acceptance lists of settings-skills.md and settings-mcps.md.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canRefresh, commandLine, connectAction, description, draftOf, endpoint, isDraftValid, isPresetConnected, isServerUrl, offeredPresets, NEW_DRAFT, pairs, removeWord, serverOf, splitCommand, statusMark, uniqueName, whyNotValid, type Server} from './mcps.ts';
import {activation, activationSummary, createdToast, declared, definition, entries, fileOrder, groups, isPatternRefused, showsAgents, skillDocument, skillId, skillPath, type Skill, displayName, whyNotSubmitted} from './skills.ts';

// ---- Skills

const skill = (path: string, more: Partial<Skill> = {}): Skill => ({path, name: path.split('/').at(-1)!, group: path.startsWith('user/') ? 'user' : 'builtin', creator: path.startsWith('user/') ? 'user' : 'builtin', ...more});

test('the four groups, their membership and order; My Skills absent when empty; what Settings leaves out, with the skills that need password commands Aux does not offer', () => {
  const all = [skill('builtin/visualize'), skill('builtin/aux'), skill('builtin/research'), skill('builtin/bitwarden'), skill('builtin/apple-passwords'), skill('user/weekly'), skill('builtin/linkedin'), skill('builtin/password-manager'), skill('builtin/gated', {metadata: {settingsGate: 'x'}}), skill('builtin/inner', {metadata: {metadata: {internal: true}}}), skill('builtin/site', {group: 'builtin-site-specific'}), skill('builtin/zeta-system', {name: 'zeta'})];
  assert.deepEqual(groups(all).map(group => [group.title, group.skills.map(each => each.name)]), [['My Skills', ['weekly']], ['Built-in Skills', ['research', 'zeta']], ['System', ['aux', 'visualize']], ['Password Manager', ['bitwarden']]]);
  assert.deepEqual(groups([]).map(group => group.title), ['Built-in Skills', 'System', 'Password Manager']);
});

test('agent and background creations have a separate section and keep user controls', () => {
  const created = skill('user/review', {metadata: {auxCreatedBy: 'agent'}});
  const learned = skill('user/status', {metadata: {auxCreatedBy: 'background_review'}});
  const mine = skill('user/edited-by-agent', {metadata: {auxCreatedBy: 'user'}});
  assert.deepEqual(groups([created, mine, learned]).slice(0, 2), [
    {title: 'My Skills', skills: [mine]},
    {title: 'Created by Aux', skills: [created, learned]},
  ]);
  assert.equal(showsAgents(learned, true), true);
});

test('a skill’s id is its path made safe for an address, and reads back', () => {
  for (const path of ['user/weekly', 'builtin/aux/SKILL.md', 'user/日本語/メモ', 'user/a?b>c']) assert.equal(skillPath(skillId(path)), path);
  assert.doesNotMatch(skillId('user/a?b>c~~~'), /[+/=]/);
});

test('the definition file’s front matter is split from its instructions, and its lines make the table', () => {
  const file = '---\nname: weekly\ndescription: Review the week\nkeywords: [metrics, review]\n---\n# Steps\n\nDo it.';
  assert.deepEqual(definition(file), {frontMatter: 'name: weekly\ndescription: Review the week\nkeywords: [metrics, review]', body: '# Steps\n\nDo it.'});
  assert.deepEqual([definition('# No front matter'), declared(definition(file).frontMatter), declared('keywords:')], [{frontMatter: '', body: '# No front matter'}, [['Name', 'weekly'], ['Description', 'Review the week'], ['Keywords', 'metrics, review']], [['Keywords', '-']]]);
});

test('keywords and patterns are split at line breaks and commas; a pattern with a scheme or a space is refused; the summary’s three forms', () => {
  assert.deepEqual(entries(' metrics, weekly review\n\n report ,'), ['metrics', 'weekly review', 'report']);
  assert.deepEqual(['github.com/**', 'https://github.com/**', 'git hub.com'].map(isPatternRefused), [false, true, true]);
  assert.deepEqual([activationSummary([], []), activationSummary(['a'], []), activationSummary(['a', 'b'], ['x.com/**']), activationSummary([], ['a', 'b'])], ['Manual only', '1 keyword', '2 keywords · 1 website', '2 websites']);
});

test('the agents select’s four conditions; the file order; the override toast', () => {
  const mine = skill('user/weekly');
  assert.deepEqual([showsAgents(mine, true), showsAgents(mine, false), showsAgents(skill('builtin/aux'), true), showsAgents({...mine, siteSpecific: true}, true), showsAgents({...mine, path: 'other/weekly'}, true)], [true, false, false, false, false]);
  assert.deepEqual(fileOrder(['notes.md', 'scripts/run.sh', 'SKILL.md', 'assets/a.png', 'README.md']), ['SKILL.md', 'assets/a.png', 'scripts/run.sh', 'notes.md', 'README.md']);
  assert.deepEqual([createdToast('Weekly', false), createdToast('Aux', true)], ['Created Weekly.', 'Created Aux. It will override the built-in skill.']);
});

// ---- MCPs

const http = (more: object = {}): Server => ({enabled: true, transport: 'streamable-http', url: 'https://mcp.example.com/mcp', auth: {type: 'auto'}, ...more});
const stdio = (command = 'npx', args = ['-y', '@example/mcp-server']): Server => ({enabled: true, transport: 'stdio', command, args, env: {}});

test('the description’s three endpoint forms and the tool count, singular and plural', () => {
  assert.deepEqual([endpoint(http()), endpoint(stdio('node', ['my server.js', '--name=a "b"'])), endpoint(stdio('', []))], ['https://mcp.example.com/mcp', 'node "my server.js" "--name=a \\"b\\""', 'No endpoint configured']);
  assert.deepEqual([description(http(), {tools: [{name: 'a'}]}, undefined), description(http(), {tools: []}, {status: 'unreachable', message: 'Timed out.'}), description(stdio(), undefined, undefined)], ['1 tool cached · https://mcp.example.com/mcp', '0 tools cached · Timed out.', '0 tools cached · npx -y @example/mcp-server']);
});

test('the status mark’s colours and labels; the menu’s first item by state; Disconnect against Delete', () => {
  assert.deepEqual([statusMark({status: 'connected'}), statusMark({status: 'connected', authStatus: 'required'}), statusMark({status: 'invalid_server'}), statusMark({status: 'unreachable'}), statusMark({status: 'idle'})?.colour, statusMark(undefined)], [{label: 'Connected', colour: 'emerald'}, {label: 'Connected · Auth required', colour: 'amber'}, {label: 'Invalid server', colour: 'red'}, {label: 'Unreachable', colour: 'red'}, 'muted', undefined]);
  assert.deepEqual([connectAction(undefined), connectAction({status: 'connecting'}), connectAction({status: 'connected'}), connectAction({status: 'connected', authStatus: 'required'}), connectAction({status: 'unreachable'})], ['Connect', 'Cancel', 'Reconnect', 'Authorize', 'Retry']);
  assert.deepEqual([removeWord(http(), {status: 'connected'}), removeWord(http(), {status: 'connected', authStatus: 'required'}), removeWord(http(), undefined), removeWord(stdio(), {status: 'connected'}), removeWord(http({auth: {type: 'none'}}), {status: 'connected'})], ['Disconnect', 'Delete', 'Delete', 'Delete', 'Delete']);
  assert.deepEqual([canRefresh(stdio(), undefined), canRefresh(http(), {status: 'connected'}), canRefresh(http(), {status: 'unreachable'}), canRefresh(http({enabled: false}), {status: 'connected'})], [true, true, false, false]);
});

test('names stay complete and exact duplicates get a suffix', () => {
  const long = 'a'.repeat(40);
  assert.deepEqual([uniqueName('granola', []), uniqueName('granola', ['granola']), uniqueName('granola', ['granola', 'granola_2']), uniqueName(long, []), uniqueName(long, ['a'.repeat(32)]), uniqueName(long, [long, `${long}_2`]), uniqueName('Research · docs.example', [])], ['granola', 'granola_2', 'granola_3', long, long, `${long}_3`, 'Research · docs.example']);
});

test('a command is split like a shell, and written back the same', () => {
  assert.deepEqual([splitCommand('npx -y @example/mcp-server'), splitCommand('node "my server.js" \'--name=a b\''), splitCommand('run a\\ b \\"q\\"'), splitCommand('  spaced   out  '), splitCommand('tool ""'), splitCommand('')], [['npx', '-y', '@example/mcp-server'], ['node', 'my server.js', '--name=a b'], ['run', 'a b', '"q"'], ['spaced', 'out'], ['tool', ''], []]);
  for (const words of [['node', 'my server.js', 'a"b', ''], ['npx', '-y', 'x']]) assert.deepEqual(splitCommand(commandLine(words[0]!, words.slice(1))), words);
});

test('env and headers are KEY=value lines; a URL is https anywhere and http on the person\'s own Mac, LAN or tailnet', () => {
  assert.deepEqual([pairs('TOKEN=abc\n\nREGION = eu=west '), pairs('TOKEN'), pairs('=x'), pairs('')], [{TOKEN: 'abc', REGION: ' eu=west'}, undefined, undefined, {}]);
  assert.deepEqual(['https://mcp.example.com/mcp', 'http://localhost:3000/mcp', 'http://127.0.0.1/mcp', 'http://[::1]:8080/', 'http://mcp.example.com/', 'ftp://x.y', 'nonsense'].map(isServerUrl), [true, true, true, true, false, false, false]);
  assert.deepEqual(['http://app.localhost:3000/mcp', 'http://192.168.1.20:8080/mcp', 'http://10.0.0.5/mcp', 'http://172.20.1.1/', 'http://100.101.102.103:8000/', 'http://gpu.local:1234/', 'http://box.tail1234.ts.net/', 'http://nas:9000/', 'http://[fd12:3456::1]/', 'http://172.32.0.1/', 'http://169.254.169.254/latest/', 'https://169.254.169.254/', 'http://metadata.google.internal/', 'http://[::ffff:127.0.0.1]:8080/', 'http://[::]:3000/'].map(isServerUrl),
    [true, true, true, true, true, true, true, true, true, false, true, true, true, true, true], 'a metadata address the person types is theirs to use; a local address counts in any spelling');
});

test('what is saved: a client secret only when typed; an edit shows saved secrets blank and 1Password references as typed; the form’s validity', () => {
  assert.deepEqual(serverOf({...NEW_DRAFT, name: 'granola', url: ' https://mcp.example.com/mcp ', clientId: 'id1'}), {server: {enabled: true, transport: 'streamable-http', url: 'https://mcp.example.com/mcp', auth: {type: 'auto', clientId: 'id1'}}});
  assert.equal(serverOf({...NEW_DRAFT, url: 'https://x.y', clientSecret: 's3'}).clientSecret, 's3');
  assert.deepEqual(serverOf({...NEW_DRAFT, transport: 'stdio', command: 'node "my server.js"', env: 'TOKEN=abc'}).server, {enabled: true, transport: 'stdio', command: 'node', args: ['my server.js'], env: {TOKEN: 'abc'}});
  // The page is given saved secrets blank and a reference as it is (vendor/aux-daemon/namespaces/mcp.mjs hiddenServer).
  assert.deepEqual([draftOf('local', {enabled: true, transport: 'stdio', command: 'node', args: ['my server.js'], env: {TOKEN: '', KEY: 'op://Dev/Granola/token'}}).env, draftOf('h', http({auth: {type: 'headers', headers: {Authorization: ''}}})).headers], ['TOKEN=\nKEY=op://Dev/Granola/token', 'Authorization=']);
  const valid = {...NEW_DRAFT, name: 'granola', url: 'https://mcp.example.com/mcp'};
  assert.deepEqual([isDraftValid(valid), isDraftValid({...valid, name: 'Research · docs.example'}), isDraftValid({...valid, name: 'x'.repeat(48)}), isDraftValid({...valid, name: '   '}), isDraftValid({...valid, name: '__proto__'}), isDraftValid({...valid, url: 'http://mcp.example.com'}), isDraftValid({...valid, auth: 'headers', headers: 'broken'}), isDraftValid({...valid, transport: 'stdio'}), isDraftValid({...valid, transport: 'stdio', command: 'npx x', env: 'A=1'})], [true, true, true, false, false, false, false, false, true]);
});

test('a preset is hidden once a saved server matches its address or its command', () => {
  assert.deepEqual([isPresetConnected(http(), [http({url: 'https://MCP.example.com/mcp/#tools'})]), isPresetConnected(http(), [http({url: 'https://mcp.example.com/other'})]), isPresetConnected(stdio(), [stdio()]), isPresetConnected(stdio(), [stdio('npx', ['other'])]), isPresetConnected(http(), [stdio()])], [true, false, true, false, false]);
});

test('a skill shows its display name: its own name, else its id capitalised with initialisms upper-case', () => {
  const named = (name: string, path: string) => displayName({name, path});
  assert.deepEqual([named('chrome', 'builtin/chrome/SKILL.md'), named('docx', 'builtin/docx/SKILL.md'), named('google-accounts', 'builtin/google-accounts/SKILL.md'), named('x-twitter', 'builtin/x-twitter/SKILL.md'), named('aux', 'builtin/aux/SKILL.md'), named('Trip planner', 'user/trip/SKILL.md'), named('pdf-to-csv', 'user/pdf-to-csv/SKILL.md')], ['Chrome', 'DOCX', 'Google Accounts', 'X / Twitter', 'Aux', 'Trip planner', 'PDF To CSV']);
});

test('the presets offered are those not yet saved: the same address, or the same command', () => {
  const figma: Server = {enabled: true, transport: 'streamable-http', url: 'http://127.0.0.1:3845/mcp/', auth: {type: 'none'}};
  const blender: Server = {enabled: false, transport: 'stdio', command: 'uvx', args: ['blender-mcp'], env: {}};
  assert.deepEqual([offeredPresets([]).map(preset => preset.name), offeredPresets([figma, blender]).map(preset => preset.name)], [['Granola', 'Figma', 'Blender'], ['Granola']]);
});

test('a skill file shows its fields in order: its title, then the description unquoted and the keywords, then the rest', () => {
  const page = skillDocument("name: chrome\ndescription: 'Read this when you need Chrome.'\nicon: /x.jpg", '# Chrome extension APIs\n\nThe chrome global.');
  assert.deepEqual(page, {title: 'Chrome extension APIs', rows: [['Description', 'Read this when you need Chrome.'], ['Keywords', '-']], rest: '\nThe chrome global.'});
  assert.deepEqual(skillDocument('keywords: [tabs, history]', 'No heading.'), {rows: [['Description', '-'], ['Keywords', 'tabs, history']], rest: 'No heading.'});
});

test("an edit starts from the skill's own keywords and website patterns, as the daemon writes them or as a person may", () => {
  // The daemon's own front matter (its YAML writer): one entry to a line, quoted where YAML needs it.
  const written = 'name: "Weekly: metrics"\ndescription: Review the week\ndisabled: true\nsiteSpecific: true\nagents:\n  - aux\nautoInject:\n  keywords:\n    - weekly metrics\n    - it\'s\n  url:\n    - github.com/**\n    - "*.atlassian.net/**"\nversion: 2';
  assert.deepEqual(activation(written), {keywords: ['weekly metrics', "it's"], websites: ['github.com/**', '*.atlassian.net/**']});
  assert.deepEqual(activation("autoInject:\n  keywords: [metrics, 'weekly review', \"a, b\"]\n  url: github.com/**"), {keywords: ['metrics', 'weekly review', 'a, b'], websites: ['github.com/**']});
  assert.deepEqual(activation('autoInject: {keywords: [metrics, review], url: [x.com/**]}'), {keywords: ['metrics', 'review'], websites: ['x.com/**']});
  assert.deepEqual([activation('name: plain\ndescription: None'), activation('autoInject:\n  url:\n    - a.com/**')], [{keywords: [], websites: []}, {keywords: [], websites: ['a.com/**']}]);
  // What the dialog shows is what `entries` reads back on save: nothing is lost on the way round.
  const {keywords, websites} = activation(written);
  assert.deepEqual([entries(keywords.join(', ')), entries(websites.join('\n'))], [keywords, websites]);
});

test('a disabled Add or Create says what it still needs', () => {
  const server = {...NEW_DRAFT, name: 'docs', url: 'https://mcp.example.com'};
  assert.deepEqual(
    [whyNotValid({...server, name: ' '}), whyNotValid({...server, url: ''}), whyNotValid({...server, url: 'ftp://x'}), whyNotValid({...server, auth: 'headers', headers: 'broken'}), whyNotValid({...server, transport: 'stdio', command: ''}), whyNotValid({...server, transport: 'stdio', command: 'npx x', env: 'A'}), whyNotValid(server)],
    ['Add a name to continue.', 'Add the server’s URL to continue.', 'Use an https:// address, or http:// on your own network.', 'Write each line as KEY=value.', 'Add a command to continue.', 'Write each line as KEY=value.', undefined],
  );
  assert.deepEqual([whyNotSubmitted({name: '', body: 'x'}), whyNotSubmitted({name: 'x', body: ' '}), whyNotSubmitted({name: 'x', body: 'y'})], ['Add a name to continue.', 'Add instructions to continue.', undefined]);
});
