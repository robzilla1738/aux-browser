// SSH Projects: a coding agent's CLI on a Project's host. A chat there uses the host's own sign-in;
// Aux says when the CLI is missing or signed out there, with the command that fixes it, and sends a key it holds only to
// a host the person turned that on for. The host is this Mac's `/bin/sh` with a home and login PATH of the test's own.
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {providerById} from '../src/provider-cli/catalog.mjs';

const {createRemoteWorkspace, localShell} = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const {createSshHostStore} = await import(new URL('../src/ssh/config.ts', import.meta.url).href);
const {agentOnHost, createHostAgents, hostKeyEnvironment} = await import(new URL('../src/ssh/host-agents.ts', import.meta.url).href);

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-host-agents-')));
const home = path.join(scratch, 'home'), bin = path.join(home, 'bin'), late = path.join(home, 'late'), folder = path.join(home, 'project');
for (const dir of [bin, late, folder]) mkdirSync(dir, {recursive: true});
// Claude Code's own status, as `claude auth status --json` answers it, signed in while the file `signed-in` is there.
writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n[ "$1 $2 $3" = "auth status --json" ] || exit 2\n`
  + `if [ -f "${home}/signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; else echo '{"loggedIn":false}'; exit 1; fi\n`);
chmodSync(path.join(bin, 'claude'), 0o755);
writeFileSync(path.join(home, '.profile'), `PATH="${bin}:/usr/bin:/bin"; export PATH\n`);
const saved = {HOME: process.env.HOME, SHELL: process.env.SHELL};
Object.assign(process.env, {HOME: home, SHELL: '/bin/sh'});
test.after(() => {
  Object.assign(process.env, saved);
  rmSync(scratch, {recursive: true, force: true});
});

const workspace = createRemoteWorkspace({shell: localShell(), folder, label: 'devbox', hostId: 'devbox'});
/** A host that answers with `os` and one canned status run. */
const fakeHost = (os, answer) => ({ready: async () => ({os}), access: {run: async () => ({exitCode: answer.exitCode, stdout: Buffer.from(answer.stdout ?? ''), stderr: Buffer.from(answer.stderr ?? '')})}});

test('a CLI signed out on the host says so, with its own sign-in command; signed in, it is ready', async () => {
  rmSync(path.join(home, 'signed-in'), {force: true});
  assert.deepEqual(await agentOnHost(workspace, providerById('claude')),
    {id: 'claude', product: 'Claude Code', state: 'signed-out', action: {kind: 'sign-in', command: 'claude auth login'}});
  writeFileSync(path.join(home, 'signed-in'), '');
  assert.deepEqual(await agentOnHost(workspace, providerById('claude')), {id: 'claude', product: 'Claude Code', state: 'ready'});
});

test('a CLI missing from the host\'s login PATH says so, with the install command for that host', async () => {
  // This Mac is the host here: a Mac gets the Homebrew command.
  assert.deepEqual(await agentOnHost(workspace, providerById('codex')),
    {id: 'codex', product: 'Codex CLI', state: 'missing', action: {kind: 'install', command: 'brew install --cask codex'}});
  // Off a Mac, the vendor's own installer.
  assert.deepEqual((await agentOnHost(fakeHost('Linux', {exitCode: 127}), providerById('claude'))).action,
    {kind: 'install', command: 'curl -fsSL https://claude.ai/install.sh | bash'});
  assert.deepEqual((await agentOnHost(fakeHost('Linux', {exitCode: 127}), providerById('codex'))).action, {kind: 'install', command: 'npm install -g @openai/codex'});
  assert.deepEqual((await agentOnHost(fakeHost('Linux', {exitCode: 127}), providerById('grok'))).action, {kind: 'install', command: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash'});
  // A CLI with no installer of its own: the page that says how.
  assert.deepEqual((await agentOnHost(fakeHost('Linux', {exitCode: 127}), providerById('muse'))).action, {kind: 'install', url: 'https://muse.meta.com'});
});

test('a key the person sends to the host makes a signed-out CLI there ready, and says whose key it is', async () => {
  const signedOut = fakeHost('Linux', {exitCode: 1, stdout: 'aux-found /usr/local/bin/claude\n{"loggedIn":false}\n'});
  assert.deepEqual(await agentOnHost(signedOut, providerById('claude'), 'anthropic'), {id: 'claude', product: 'Claude Code', state: 'ready', key: 'anthropic'});
  // A status it can't read is unknown, never a guess either way.
  assert.equal((await agentOnHost(fakeHost('Linux', {exitCode: 3, stdout: 'aux-found /x/claude\nsegfault\n'}), providerById('claude'))).state, 'unknown');
});

test('Aux sends a key it holds only to a host the person turned that on for, and only a key it has', async () => {
  const has = {anthropic: 'sk-ant-test', 'vercel-ai-gateway': 'vck-test'};
  const keyFor = async provider => has[provider];
  assert.equal(await hostKeyEnvironment('claude', {}, keyFor), undefined, 'off until turned on');
  assert.equal(await hostKeyEnvironment('codex', {sendKeys: ['anthropic']}, keyFor), undefined, 'only for a CLI that uses it');
  assert.deepEqual(await hostKeyEnvironment('claude', {sendKeys: ['anthropic']}, keyFor), {provider: 'anthropic', env: {ANTHROPIC_API_KEY: 'sk-ant-test'}});
  assert.deepEqual(await hostKeyEnvironment('claude', {sendKeys: ['vercel-ai-gateway']}, keyFor),
    {provider: 'vercel-ai-gateway', env: {ANTHROPIC_BASE_URL: 'https://ai-gateway.vercel.sh', ANTHROPIC_AUTH_TOKEN: 'vck-test', ANTHROPIC_API_KEY: ''}});
  assert.equal(await hostKeyEnvironment('claude', {sendKeys: ['anthropic']}, async () => undefined), undefined, 'a key since removed from Aux is not sent');
});

test('the per-host choice is kept on the host, lists only keys Aux has, and leaves the connection as it was', async () => {
  const store = createSshHostStore(path.join(scratch, 'ssh-hosts.json'));
  const saved = store.save({name: 'devbox', host: 'devbox.local', defaultPath: folder});
  const ssh = {storeFor: () => store, workspaceFor: () => workspace};
  const keys = {anthropic: 'sk-ant-test'};
  const agents = createHostAgents({ssh, keyFor: async (_account, provider) => keys[provider]});
  assert.deepEqual(await agents.keyChoices(1, saved.id), [{provider: 'anthropic', name: 'Anthropic', product: 'Claude Code', on: false}]);
  assert.equal(await agents.environment(1, saved.id, 'claude'), undefined);
  const turned = agents.setKey(1, saved.id, 'anthropic', true);
  assert.deepEqual(turned.sendKeys, ['anthropic']);
  assert.equal(turned.updatedAt, saved.updatedAt, 'the connection settings did not change');
  assert.deepEqual(await agents.environment(1, saved.id, 'claude'), {ANTHROPIC_API_KEY: 'sk-ant-test'});
  // Editing the connection keeps the choice; turning it off removes it.
  assert.deepEqual(store.save({...store.get(saved.id), name: 'devbox 2'}).sendKeys, ['anthropic']);
  assert.equal(agents.setKey(1, saved.id, 'anthropic', false).sendKeys, undefined);
  assert.throws(() => agents.setKey(1, saved.id, 'openai', true), /No CLI on a host uses this key/);
});

test('the Project\'s agents: each CLI this Mac has, as it stands on the host, asked again on Check again', async () => {
  const store = createSshHostStore(path.join(scratch, 'ssh-hosts-2.json'));
  const host = store.save({name: 'devbox', host: 'devbox.local'});
  const at = createRemoteWorkspace({shell: localShell(), folder, label: 'devbox', hostId: host.id});
  const agents = createHostAgents({ssh: {storeFor: () => store, workspaceFor: () => at}, keyFor: async () => undefined});
  rmSync(path.join(home, 'signed-in'), {force: true});
  const project = {id: 'p', workspacePath: '/x'};
  let found = agents.on(1, project, ['claude', 'codex', 'local']);
  assert.deepEqual(found.host, {id: host.id, name: 'devbox'});
  assert.deepEqual((await found.agents).map(agent => [agent.id, agent.state]), [['claude', 'signed-out'], ['codex', 'missing']]);
  // Codex installed on the host, its login profile updated: kept answers until Check again learns the login PATH anew.
  writeFileSync(path.join(late, 'codex'), '#!/bin/sh\necho "Logged in using ChatGPT"\n');
  chmodSync(path.join(late, 'codex'), 0o755);
  writeFileSync(path.join(home, '.profile'), `PATH="${late}:${bin}:/usr/bin:/bin"; export PATH\n`);
  assert.equal((await agents.on(1, project, ['codex']).agents)[0].state, 'missing');
  found = agents.on(1, project, ['codex'], {refresh: true});
  assert.equal((await found.agents)[0].state, 'ready');
  // The card's own polls see it too, a little later: a missing CLI is looked for again on the login PATH learned anew.
  rmSync(path.join(late, 'codex'));
  const polled = createHostAgents({ssh: {storeFor: () => store, workspaceFor: () => at}, keyFor: async () => undefined, pendingMs: 0});
  assert.equal((await polled.on(1, project, ['codex']).agents)[0].state, 'missing');
  writeFileSync(path.join(late, 'codex'), '#!/bin/sh\necho "Logged in using ChatGPT"\n');
  chmodSync(path.join(late, 'codex'), 0o755);
  assert.equal((await polled.on(1, project, ['codex']).agents)[0].state, 'ready');
  // Turning the person's key on for the host asks again, and the signed-out CLI is ready with it.
  writeFileSync(path.join(home, '.profile'), `PATH="${bin}:/usr/bin:/bin"; export PATH\n`);
  const keyed = createHostAgents({ssh: {storeFor: () => store, workspaceFor: () => at}, keyFor: async () => 'sk-ant-test'});
  keyed.setKey(1, host.id, 'anthropic', true);
  assert.deepEqual(await keyed.on(1, project, ['claude']).agents, [{id: 'claude', product: 'Claude Code', state: 'ready', key: 'anthropic'}]);
});
