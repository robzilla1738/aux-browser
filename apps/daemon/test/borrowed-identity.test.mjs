// The daemon must not ship other products' OAuth identities, editor headers, or billing headers.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO} from './helpers.mjs';

const FORBIDDEN = Object.freeze(['app_EMoamEEZ73f0CkXaXp7hrann', 'SXYxLmI1MDdhMDhjODdlY2ZlOTg=', 'Iv1.b507a08c87ecfe98',
  'OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl', '9d1c250a-e61b-44d9-88ed-5944d1962f5e', 'b1a00492-073a-47ea-816f-4c329264a828',
  '17e5f671-d194-4dfb-9706-5516cb48c098', '1031625952748946', 'Copilot-Integration-Id', 'vscode-chat', 'GitHubCopilotChat',
  'copilot-chat/', 'Editor-Plugin-Version', 'Editor-Version', 'xai-grok-cli', 'x-grok-client-version', 'grok-cli:access',
  'claude-cli/', 'x-anthropic-billing-header', '59cf53e54c78']);

const DIST = path.join(REPO, 'apps/daemon/dist');
const files = folder => readdirSync(folder).flatMap(name => {
  const file = path.join(folder, name);
  return statSync(file).isDirectory() ? files(file) : /\.(m?js|json)$/.test(name) ? [file] : [];
});

test('the built daemon contains none of the borrowed identities', () => {
  const found = files(DIST).flatMap(file => {
    const text = readFileSync(file, 'utf8');
    return FORBIDDEN.filter(value => text.includes(value)).map(value => `${path.relative(DIST, file)}: ${value.slice(0, 24)}…`);
  });
  assert.deepEqual(found, []);
});
