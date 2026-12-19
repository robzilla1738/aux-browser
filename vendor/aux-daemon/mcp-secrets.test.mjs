import assert from 'node:assert/strict';
import test from 'node:test';
import {hiddenServer, hiddenSettings, keptSecrets} from './namespaces/mcp.mjs';

test('MCP secrets: pages see names with blank values, and a blank sent back keeps the stored value (XSA-9)', () => {
  const stdio = {transport: 'stdio', command: 'npx', args: [], env: {TOKEN: 'secret', MODE: 'fast'}, enabled: true};
  const http = {transport: 'streamable-http', url: 'https://mcp.example', auth: {type: 'headers', headers: {Authorization: 'Bearer abc'}}, enabled: true};
  assert.deepEqual(hiddenServer(stdio).env, {TOKEN: '', MODE: ''});
  assert.deepEqual(hiddenServer(http).auth, {type: 'headers', headers: {Authorization: ''}});
  assert.deepEqual(hiddenServer({transport: 'streamable-http', url: 'u', auth: {type: 'auto'}}), {transport: 'streamable-http', url: 'u', auth: {type: 'auto'}});
  const settings = {theme: 'dark', mcp: {servers: {files: stdio, remote: http}, inventories: {}}};
  assert.equal(JSON.stringify(hiddenSettings(settings)).includes('secret'), false);
  assert.equal(settings.mcp.servers.files.env.TOKEN, 'secret', 'the stored settings are untouched');
  assert.deepEqual(keptSecrets({...stdio, env: {TOKEN: '', MODE: 'slow', NEW: 'x'}}, stdio).env, {TOKEN: 'secret', MODE: 'slow', NEW: 'x'});
  assert.deepEqual(keptSecrets({...http, auth: {type: 'headers', headers: {Authorization: ''}}}, http).auth.headers, {Authorization: 'Bearer abc'});
  assert.deepEqual(keptSecrets({...stdio, env: {TOKEN: ''}}, undefined).env, {TOKEN: ''}, 'a new server keeps what it was given');
});
