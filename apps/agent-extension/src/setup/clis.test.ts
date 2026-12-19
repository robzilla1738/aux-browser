// What a coding agent's row in Connect your models says and offers (clis.ts), state by state.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cliView, settle, type CliRow} from './clis.ts';

const codex = (row: Partial<CliRow>): CliRow => ({providerId: 'openai-codex', ...row});
const brief = (row: CliRow, run?: Parameters<typeof cliView>[1]) => {
  const {status, command, next} = cliView(row, run);
  return [status, command ?? null, next ? `${next.kind}:${next.label}` : null];
};

test('each state shows where the agent stands, the exact command its one action runs, and that action', () => {
  assert.deepEqual(brief(codex({state: 'ready', version: '0.129.0'})), ['Connected · 0.129.0', null, null]);
  assert.deepEqual(brief(codex({state: 'signed-out', login: 'codex login'})), ['Installed, signed out', 'codex login', 'run:Sign in']);
  assert.deepEqual(brief(codex({state: 'not-installed', install: {command: 'brew install --cask codex', url: 'https://developers.openai.com/codex/cli'}})), ['Not installed', 'brew install --cask codex', 'run:Install']);
  assert.deepEqual(brief(codex({state: 'not-installed', install: {command: 'brew install --cask codex', url: 'u', needs: {tool: 'brew', name: 'Homebrew', url: 'https://brew.sh', command: 'install-brew'}}})), ['Needs Homebrew', 'install-brew', 'run:Install Homebrew']);
  assert.deepEqual(brief(codex({state: 'not-installed', install: {command: 'npm i -g x', url: 'u', needs: {tool: 'npm', name: 'Node.js', url: 'https://nodejs.org/en/download'}}})), ['Needs Node.js', null, 'open:Get Node.js']);
  assert.deepEqual(brief(codex({state: 'not-installed', install: {command: null, url: 'https://muse.meta.com'}})), ['Not installed', null, 'open:Install guide']);
  assert.deepEqual(brief(codex({state: 'ready', version: '0.1.0', compatibility: {status: 'broken', update: 'brew upgrade --cask codex'}})), ['Needs an update · 0.1.0', 'brew upgrade --cask codex', 'run:Update']);
  assert.deepEqual(brief(codex({state: 'error'})), ['Aux couldn’t check it', null, 'check:Check again']);
});

test('while a command runs there is nothing to press; one that ended short says so and offers Retry', () => {
  const row = codex({state: 'not-installed', install: {command: 'brew install --cask codex', url: 'u'}});
  const run = {task: 'install' as const, command: 'brew install --cask codex', slot: 's'};
  assert.deepEqual(brief(row, run), ['Installing…', 'brew install --cask codex', null]);
  assert.deepEqual(brief(row, {...run, outcome: 'failed'}), ['Install didn’t finish', 'brew install --cask codex', 'run:Retry']);
  assert.deepEqual(brief(row, {...run, outcome: 'missing'}), ['Installed, but Aux can’t find it yet', 'brew install --cask codex', 'check:Check again']);
  assert.deepEqual(brief(row, {...run, outcome: 'refused', error: 'The daemon is away.'}), ['The daemon is away.', 'brew install --cask codex', 'run:Retry']);
});

test('a command that ended settles the row by where the agent now stands', () => {
  assert.equal(settle('sign-in', 0, codex({state: 'ready'})), 'connected');
  assert.equal(settle('install', 0, codex({state: 'signed-out'})), 'next', 'installed: on to signing in');
  assert.equal(settle('install', 0, codex({state: 'not-installed'})), 'missing');
  assert.equal(settle('install', 1, codex({state: 'not-installed'})), 'failed');
  assert.equal(settle('prerequisite', 0, codex({state: 'not-installed', install: {command: 'brew install --cask codex', url: 'u'}})), 'next', 'Homebrew in: on to the install');
  assert.equal(settle('sign-in', 0, codex({state: 'signed-out'})), 'failed', 'a sign-in that ended without one');
  assert.equal(settle('update', 0, codex({state: 'ready', compatibility: {status: 'broken'}})), 'failed');
});
