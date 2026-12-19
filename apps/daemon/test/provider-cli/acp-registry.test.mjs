// The ACP registry as data (acp-registry.mjs): what Aux offers from it, and the cached copy offline.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {REGISTRY_URL, createAcpRegistry, registryAgents} from '../../src/provider-cli/acp-registry.mjs';
import {parseCommand, showCommand} from '../../src/provider-cli/local-agents.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-acp-registry-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
const REGISTRY = {version: '1.0.0', agents: [
  {id: 'goose', name: 'goose', version: '1.60.2', description: 'An agent', website: 'https://block.github.io/goose/',
    distribution: {binary: {'darwin-aarch64': {archive: 'https://github.com/block/goose/releases/download/v1.60.2/goose.tar.bz2', cmd: './goose', args: ['acp']}}}},
  {id: 'qwen-code', name: 'Qwen Code', version: '0.28.0', distribution: {npx: {package: '@qwen-code/qwen-code@0.28.0', args: ['--acp']}}},
  {id: 'codex-acp', name: 'Codex', version: '1.0.0', distribution: {npx: {package: 'codex-acp@1.0.0'}}},
  {id: 'floating', name: 'Floating', version: '1.0.0', distribution: {npx: {package: 'floating@latest'}}},
  {id: 'linux-only', name: 'Linux only', version: '1.0.0', distribution: {binary: {'linux-x86_64': {archive: 'https://example.com/a.tgz', cmd: './a'}}}},
  {id: 'needs-env', name: 'Needs env', version: '1.0.0', distribution: {uvx: {package: 'needs-env==1.0.0', env: {MODEL: 'x'}}}},
  {id: 'Bad Id', name: 'Bad', version: '1.0.0', distribution: {npx: {package: 'bad@1.0.0'}}},
  {id: 'plain-http', name: 'Plain', version: '1.0.0', website: 'http://example.com', distribution: {uvx: {package: 'plain==1.0.0'}}},
]};

test('what Aux offers from the registry: runnable on this Mac, pinned, keeps env, not one of its own providers', () => {
  const agents = registryAgents(REGISTRY, {skip: new Set(['codex-acp'])});
  assert.deepEqual(agents.map(agent => [agent.id, agent.argv]), [
    ['goose', ['goose', 'acp']], ['qwen-code', ['npx', '-y', '@qwen-code/qwen-code@0.28.0', '--acp']], ['needs-env', ['uvx', 'needs-env==1.0.0']], ['plain-http', ['uvx', 'plain==1.0.0']]]);
  assert.equal(agents[0].download, 'https://github.com/block/goose/releases/download/v1.60.2/goose.tar.bz2');
  assert.deepEqual(agents[2].env, {MODEL: 'x'}, 'registry entries declaring env are preserved');
  assert.equal(agents[3].website, undefined, 'only https links are kept');
});

test('the registry is fetched once in five minutes, and the last copy is shown offline', async () => {
  let clock = 0, online = true, fetches = 0;
  const fetch = async url => {
    fetches++;
    assert.equal(url, REGISTRY_URL);
    if (!online) throw Error('offline');
    return new Response(JSON.stringify(REGISTRY), {headers: {'content-type': 'application/json'}});
  };
  const file = path.join(scratch, 'acp-registry.json');
  const registry = createAcpRegistry({file, fetch, now: () => clock});
  assert.equal((await registry.list()).agents.length, 5);
  await registry.list();
  assert.equal(fetches, 1);
  online = false;
  clock += 6 * 60_000;
  const later = await createAcpRegistry({file, fetch, now: () => clock}).list();
  assert.deepEqual([later.offline, later.fetchedAt, later.agents.length], [true, 0, 5], 'a new start offline reads the copy on disk');
  await assert.rejects(createAcpRegistry({file: path.join(scratch, 'none.json'), fetch, now: () => clock}).list(), /couldn’t reach the ACP registry/);
});

test('a registry past 1 MiB is refused as it streams; a copy dated in the future is fetched again; quotes read back', async () => {
  const huge = () => new Response(new ReadableStream({pull(controller) { controller.enqueue(new Uint8Array(256 * 1024)); }}));
  await assert.rejects(createAcpRegistry({file: path.join(scratch, 'huge.json'), fetch: async () => huge()}).list(), /larger than Aux reads/);
  let fetches = 0;
  const file = path.join(scratch, 'future.json');
  writeFileSync(file, JSON.stringify({fetchedAt: 10 ** 15, registry: REGISTRY}));
  await createAcpRegistry({file, fetch: async () => (fetches++, new Response(JSON.stringify(REGISTRY))), now: () => 0}).list();
  assert.equal(fetches, 1);
  const quoted = registryAgents({agents: [{id: 'quoted', name: 'Quoted', version: '1.0.0', distribution: {npx: {package: 'quoted@1.0.0', args: ["--say=it's", 'plain']}}},
    {id: 'both', name: 'Both', version: '1.0.0', distribution: {npx: {package: 'both@1.0.0', args: [`it's "both"`]}}}]});
  assert.deepEqual(quoted.map(agent => agent.id), ['quoted'], 'an argument with both kinds of quote has no command Aux can write');
  assert.deepEqual(parseCommand(showCommand(quoted[0].argv)), quoted[0].argv);
});

test('a custom agent\'s command may start a word with the home folder; any other shell character is refused', () => {
  assert.deepEqual(parseCommand('~/.local/bin/agent acp --dir $HOME/work ${HOME}', '/Users/me'), ['/Users/me/.local/bin/agent', 'acp', '--dir', '/Users/me/work', '/Users/me']);
  assert.deepEqual(parseCommand('agent "~/kept"', '/Users/me'), ['agent', '~/kept'], 'quoted text stays as it is');
  for (const line of ['agent ~other', 'agent a~b', 'agent $PATH', 'agent $HOMEDIR']) assert.throws(() => parseCommand(line, '/Users/me'), /without a shell/, line);
});
