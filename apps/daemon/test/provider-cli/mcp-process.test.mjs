import assert from 'node:assert/strict';
import path from 'node:path';
import {once} from 'node:events';
import test from 'node:test';
import {launchMcp} from '../../src/provider-cli/mcp-process.mjs';
import {terminate} from '../../src/provider-cli/process.mjs';

test('MCP commands resolve PATH and retain bidirectional stdio, cwd and configured env', async () => {
  const cwd = path.dirname(process.execPath);
  const child = launchMcp(path.basename(process.execPath), ['-e', `
    process.stdin.once('data', data => {
      console.log(JSON.stringify({input: data.toString(), cwd: process.cwd(), value: process.env.FIXTURE_VALUE}));
      process.exit(0);
    });
  `], {cwd, env: {PATH: cwd, FIXTURE_VALUE: 'beta'}});
  try {
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const closed = once(child, 'close');
    child.stdin.end('disposable MCP request');
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(JSON.parse(output), {input: 'disposable MCP request', cwd, value: 'beta'});
  } finally {
    await terminate(child);
  }
  assert.throws(() => launchMcp('aux-nonexistent-fixture', [], {env: {PATH: cwd}}), /MCP command not found/);
});
