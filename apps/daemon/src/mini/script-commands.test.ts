import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {argumentValue, outputFor, parseScriptCommand, scanScriptCommands} from './script-commands.ts';

const RAYCAST = `#!/bin/bash
# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Open Pull Request
# @raycast.mode compact
# Optional parameters:
# @raycast.icon 🐙
# @raycast.packageName GitHub
# @raycast.argument1 { "type": "text", "placeholder": "Repo" }
# @raycast.argument2 { "type": "text", "placeholder": "Query", "optional": true, "percentEncoded": true }
# @raycast.needsConfirmation true
echo done
`;

test('a Raycast script command reads as it would in Raycast', () => {
  const command = parseScriptCommand('/s/pr.sh', RAYCAST)!;
  assert.equal(command.title, 'Open Pull Request');
  assert.equal(command.mode, 'compact');
  assert.equal(command.icon, '🐙');
  assert.equal(command.packageName, 'GitHub');
  assert.equal(command.needsConfirmation, true);
  assert.deepEqual(command.arguments.map(arg => [arg.placeholder, arg.optional, arg.percentEncoded]), [['Repo', false, false], ['Query', true, true]]);
  assert.equal(argumentValue(command.arguments[1], 'a b'), 'a%20b');
});

test('@aux. metadata works too, other comment styles count, and a script without a title is not a command', () => {
  assert.equal(parseScriptCommand('/s/a.py', '#!/usr/bin/env python3\n# @aux.title Hello\n# @aux.mode fullOutput\n')?.mode, 'fullOutput');
  assert.equal(parseScriptCommand('/s/a.js', '#!/usr/bin/env node\n// @raycast.title Node one\n')?.title, 'Node one');
  assert.equal(parseScriptCommand('/s/a.sh', '#!/bin/sh\necho hi\n'), undefined);
  assert.equal(parseScriptCommand('/s/a.sh', '# @raycast.title X\n# @raycast.mode weird\n')?.mode, 'compact');
});

test('only executable scripts with a title are listed, one folder deep', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aux-scripts-'));
  await mkdir(path.join(root, 'git'));
  await writeFile(path.join(root, 'a.sh'), RAYCAST);
  await chmod(path.join(root, 'a.sh'), 0o755);
  await writeFile(path.join(root, 'b.sh'), '# @raycast.title Not runnable\n');
  await writeFile(path.join(root, 'git', 'c.sh'), '#!/bin/sh\n# @raycast.title Pull\n');
  await chmod(path.join(root, 'git', 'c.sh'), 0o755);
  const found = await scanScriptCommands([root]);
  assert.deepEqual(found.map(command => command.title), ['Open Pull Request', 'Pull']);
});

test('compact shows the last line; full output shows all of it without colours', () => {
  assert.deepEqual(outputFor('compact', 'one\ntwo\n\n', ''), {text: 'two', last: 'two'});
  assert.equal(outputFor('fullOutput', '\x1b[32mgreen\x1b[0m\nline', '').text, 'green\nline');
  assert.equal(outputFor('silent', '', 'boom').last, 'boom');
});
