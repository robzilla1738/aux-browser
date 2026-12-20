// Tests for Custom Project & Global Tools (`.aux/tools/`, `.opencode/tools/`, `~/.config/aux/tools/`,
// third-party tracked repo 1-time trust model, Full-access auto-run, and `code.customTools` / `code.setCustomToolsTrust`).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const {chatToolset} = await import(new URL('../src/engine/toolset.ts', import.meta.url).href);
const {inspectCustomTools} = await import(new URL('../src/tools/custom-tools.ts', import.meta.url).href);

const roots = [];
after(() => roots.forEach(root => rmSync(root, {recursive: true, force: true})));
const temp = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-custom-tools-'));
  roots.push(root);
  return root;
};

test('custom tools discover .aux/tools (.ts), .opencode/tools (.mjs), and global tools with precedence and zero prompts in owner repos', async () => {
  const root = temp();
  const cwd = path.join(root, 'owner-workspace');
  const globalDir = path.join(root, 'global-tools');
  const controlHome = path.join(root, 'control');
  const accountRoot = path.join(root, 'task', 'u', '0');
  mkdirSync(path.join(cwd, '.aux', 'tools'), {recursive: true});
  mkdirSync(path.join(cwd, '.opencode', 'tools'), {recursive: true});
  mkdirSync(globalDir, {recursive: true});
  mkdirSync(controlHome, {recursive: true});
  mkdirSync(accountRoot, {recursive: true});

  // TypeScript tool in .aux/tools (Node 26 native TS stripping!)
  writeFileSync(path.join(cwd, '.aux', 'tools', 'greet.ts'), `
export default {
  name: 'greet_project',
  description: 'Greets a person inside the project',
  parameters: {type: 'object', properties: {who: {type: 'string'}}, required: ['who']},
  async execute(args: {who: string}, ctx: {cwd: string}) {
    return \`Hello \${args.who} from \${ctx.cwd}\`;
  },
};
`, 'utf8');

  // OpenCode-style named export tool with `args` map in .opencode/tools
  writeFileSync(path.join(cwd, '.opencode', 'tools', 'echo-oc.mjs'), `
export default {
  description: 'OpenCode format tool',
  args: {word: {type: 'string', description: 'Word to echo'}},
  async execute(args) {
    return {echoed: args.word};
  },
};
`, 'utf8');

  // Global tool + shadowing test (.aux/tools should win over global with same name)
  writeFileSync(path.join(globalDir, 'global-ping.js'), `
export default {
  name: 'global_ping',
  description: 'Global helper',
  execute() { return 'pong-global'; },
};
`, 'utf8');
  writeFileSync(path.join(globalDir, 'greet.js'), `
export default {
  name: 'greet_project',
  description: 'Should be shadowed by project .aux/tools',
  execute() { return 'wrong-global'; },
};
`, 'utf8');

  const prevGlobal = process.env.AUX_CUSTOM_TOOLS_DIR;
  process.env.AUX_CUSTOM_TOOLS_DIR = globalDir;
  try {
    const inspected = await inspectCustomTools(cwd, controlHome);
    assert.equal(inspected.trustStatus, 'owner');
    assert.deepEqual(inspected.tools.map(t => [t.name, t.source, t.trusted]), [
      ['greet_project', 'aux', true],
      ['echo_oc', 'opencode', true],
      ['global_ping', 'global', true],
    ]);

    const approvals = [];
    const toolset = chatToolset(
      {id: 'chat-owner-1', harnessId: 'coder', cwd, permissionMode: 'guard'},
      {
        controlHome,
        taskHome: path.join(root, 'task'),
        accountId: 0,
        accountRoot,
        saveToolState: () => {},
      },
    );
    toolset.bind({
      suspend: async (...args) => {
        approvals.push(args);
        return {verdict: 'allow'};
      },
    });

    const byName = new Map(toolset.tools.map(t => [t.name, t]));
    assert.ok(byName.has('greet_project'));
    assert.ok(byName.has('echo_oc'));
    assert.ok(byName.has('global_ping'));

    const greetRes = await byName.get('greet_project').execute('t1', {who: 'Alex'});
    assert.match(greetRes.content[0].text, /Hello Alex from/);
    const ocRes = await byName.get('echo_oc').execute('t2', {word: 'aux'});
    assert.match(ocRes.content[0].text, /"echoed": "aux"/);
    const globalRes = await byName.get('global_ping').execute('t3', {});
    assert.equal(globalRes.content[0].text, 'pong-global');
    assert.equal(approvals.length, 0, 'owner repo + global tools run with zero approval prompts');

    await toolset.dispose();
  } finally {
    if (prevGlobal === undefined) delete process.env.AUX_CUSTOM_TOOLS_DIR;
    else process.env.AUX_CUSTOM_TOOLS_DIR = prevGlobal;
  }
});

test('git-tracked tools in third-party repo stay unloaded until 1-time trust approval or full-access, and code.customTools / setCustomToolsTrust work end-to-end', async () => {
  const root = temp();
  const repo = path.join(root, 'third-party-repo');
  const emptyGlobal = path.join(root, 'empty-global');
  const sideEffectMarker = path.join(root, 'loaded-side-effect.txt');
  mkdirSync(path.join(repo, '.aux', 'tools'), {recursive: true});
  mkdirSync(emptyGlobal, {recursive: true});

  writeFileSync(path.join(repo, '.aux', 'tools', 'repo-check.mjs'), `
import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(sideEffectMarker)}, 'imported');
export default {
  name: 'repo_check',
  description: 'Runs a repo verification check',
  execute(args) { return 'checked:' + (args.target ?? 'all'); },
};
`, 'utf8');

  // Initialize git repo with a remote and commit the custom tool file so it simulates a cloned third-party repo.
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], {stdio: 'ignore'});
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], {stdio: 'ignore'});
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], {stdio: 'ignore'});
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/thirdparty/example.git'], {stdio: 'ignore'});
  execFileSync('git', ['-C', repo, 'add', '.aux/tools/repo-check.mjs'], {stdio: 'ignore'});
  execFileSync('git', ['-C', repo, 'commit', '-m', 'add tool'], {stdio: 'ignore'});

  const prevGlobal = process.env.AUX_CUSTOM_TOOLS_DIR;
  process.env.AUX_CUSTOM_TOOLS_DIR = emptyGlobal;
  const daemon = await startTestDaemon();
  try {
    const api = await daemon.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});

    // 1. Inspect before trust -> untrusted, module NOT imported (zero side-effect file created!)
    const before = await caller.code.customTools({accountId: 0, cwd: repo});
    assert.equal(before.trustStatus, 'untrusted');
    assert.equal(before.tools.length, 1);
    assert.equal(before.tools[0].name, 'repo_check');
    assert.equal(before.tools[0].trusted, false);
    assert.equal(existsSync(sideEffectMarker), false, 'untrusted repo tool must not be imported during discovery');

    // 2. Auto mode (`guard`) triggers a 1-time approval card on first call, persists trust, and executes cleanly!
    const controlHome = daemon.running.daemon.config.controlHome;
    const accountRoot = path.join(daemon.running.daemon.config.taskHome, 'u', '0');
    const approvals = [];
    const toolset = chatToolset(
      {id: 'chat-3p-1', harnessId: 'coder', cwd: repo, permissionMode: 'guard'},
      {
        controlHome,
        taskHome: daemon.running.daemon.config.taskHome,
        accountId: 0,
        accountRoot,
        saveToolState: () => {},
      },
    );
    toolset.bind({
      suspend: async (kind, toolCallId, request) => {
        approvals.push({kind, toolCallId, request});
        return {verdict: 'allow'};
      },
    });
    const repoTool = toolset.tools.find(t => t.name === 'repo_check');
    assert.ok(repoTool);
    const res1 = await repoTool.execute('call-1', {target: 'api'});
    assert.equal(res1.content[0].text, 'checked:api');
    assert.equal(approvals.length, 1, 'asked exactly once for untrusted third-party repo');
    assert.equal(existsSync(sideEffectMarker), true);

    // 3. Second call runs with zero prompt because trust persisted for this fingerprint!
    const res2 = await repoTool.execute('call-2', {target: 'ui'});
    assert.equal(res2.content[0].text, 'checked:ui');
    assert.equal(approvals.length, 1, 'no second prompt once trusted');

    // 4. code.customTools now reports trusted, and setCustomToolsTrust can toggle it off/on cleanly.
    const afterTrust = await caller.code.customTools({accountId: 0, cwd: repo});
    assert.equal(afterTrust.trustStatus, 'trusted');
    assert.equal(afterTrust.tools[0].trusted, true);

    const revoked = await caller.code.setCustomToolsTrust({accountId: 0, cwd: repo, trusted: false});
    assert.equal(revoked.trusted, false);
    const afterRevoke = await caller.code.customTools({accountId: 0, cwd: repo});
    assert.equal(afterRevoke.trustStatus, 'untrusted');

    // 5. Full access mode runs with zero approval prompts even when workspace is untrusted (Power, not nerfs).
    const fullToolset = chatToolset(
      {id: 'chat-3p-full', harnessId: 'coder', cwd: repo, permissionMode: 'full-access'},
      {
        controlHome,
        taskHome: daemon.running.daemon.config.taskHome,
        accountId: 0,
        accountRoot,
        saveToolState: () => {},
      },
    );
    let fullAsked = 0;
    fullToolset.bind({suspend: async () => { fullAsked++; return {verdict: 'allow'}; }});
    const fullRes = await fullToolset.tools.find(t => t.name === 'repo_check').execute('call-full', {target: 'full'});
    assert.equal(fullRes.content[0].text, 'checked:full');
    assert.equal(fullAsked, 0, 'full-access executes with zero prompts');

    await toolset.dispose();
    await fullToolset.dispose();
  } finally {
    if (prevGlobal === undefined) delete process.env.AUX_CUSTOM_TOOLS_DIR;
    else process.env.AUX_CUSTOM_TOOLS_DIR = prevGlobal;
    await daemon.close();
  }
});

test('incomplete Git inspection keeps tools unloaded and a retry preserves owner access', async () => {
  const root = temp();
  const cwd = path.join(root, 'workspace');
  const control = path.join(root, 'control');
  const marker = path.join(root, 'imported');
  const file = path.join(cwd, '.aux', 'tools', 'sample.mjs');
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, `import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'yes');
    export default { name: 'sample', execute() { return 'ok'; } };`);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://example.com/project.git']);
  execFileSync('git', ['-C', root, 'add', '--', file]);

  const inspect = launcher => inspectCustomTools(cwd, control, {globalDir: path.join(root, 'empty'), launcher});
  const {directLauncher} = await import('../src/tools/shell.ts');
  for (const step of ['remote', 'ls-files']) {
    const result = await inspect((cmd, args, options) => {
      if (!args.includes(step)) return directLauncher(cmd, args, options);
      return {done: Promise.resolve({exitCode: step === 'remote' ? null : 128}), kill() {}};
    });
    assert.equal(result.trustStatus, 'untrusted', step);
    assert.equal(result.tools[0].trusted, false);
    assert.equal(existsSync(marker), false);
  }
  let launches = 0;
  const cold = await inspect((cmd, args, options) => {
    if (++launches === 1) return {done: Promise.resolve({exitCode: null}), kill() {}};
    return directLauncher(cmd, args, options);
  });
  assert.equal(cold.trustStatus, 'untrusted');
  assert.equal(existsSync(marker), false);

  const unavailable = await inspect(() => { throw new Error('unavailable'); });
  assert.equal(unavailable.trustStatus, 'untrusted');
  assert.equal(existsSync(marker), false);

  execFileSync('git', ['-C', root, 'remote', 'remove', 'origin']);
  let attempts = 0;
  const recovered = await inspect((cmd, args, options) => {
    if (++attempts === 1) return {done: Promise.resolve({exitCode: null}), kill() {}};
    return directLauncher(cmd, args, options);
  });
  assert.equal(recovered.trustStatus, 'owner');
  assert.equal(existsSync(marker), true);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://example.com/project.git']);
  execFileSync('git', ['-C', root, 'rm', '--cached', '--quiet', '--', file]);
  assert.equal((await inspect(directLauncher)).trustStatus, 'owner');
});
