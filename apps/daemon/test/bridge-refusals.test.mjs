// bridge-sites.json's table holds the class of every error the bridge server and the bound browser actions raise:
// known (never sent, or the browser answered) or unknown work (sent, no answer). Each throw and reject must be in it, known
// ones must mark their error, and the write boundary must take a known one without making the quit unclean.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const FILES = {'server.mjs': 'vendor/aux-daemon/bridge/server.mjs', 'bound-actions.ts': 'apps/daemon/src/browser/bound-actions.ts'};
const sites = JSON.parse(readFileSync(new URL('./bridge-sites.json', import.meta.url), 'utf8'));
const rows = Object.entries(sites).flatMap(([file, entries]) => entries.map(entry => ({file, ...entry})));
const MARKED = /unsent\(|unsentAbort\(|refusal\(|markSettled|AUX_BROWSER_ACTION_UNAVAILABLE|settle\(reject, error\)/;

test('every throw and reject in the bridge and the bound actions is in the table, once, with its class shown in the code', () => {
  for (const [file, source] of Object.entries(FILES)) {
    const lines = readFileSync(path.join(REPO, source), 'utf8').split('\n').map((text, index) => ({text, at: index + 1})).filter(({text}) => /\bthrow \b|\breject\(|settle\(reject/.test(text) && !/^\s*(\/\/|\*)/.test(text));
    const mine = rows.filter(row => row.file === file), used = new Set();
    for (const {text, at} of lines) {
      // A line equal to a row's site is that row; otherwise each row whose site the line holds.
      const exact = mine.filter(row => text.trim() === row.site), matched = exact.length ? exact : mine.filter(row => text.includes(row.site));
      assert.equal(matched.length, 1, `${file}:${at} matches ${matched.length} rows of bridge-sites.json: ${text.trim()}`);
      const [row] = matched;
      used.add(row);
      if (row.kind === 'known' && !/abortError\(route\.signal\) : unsentAbort/.test(text)) assert.match(text, MARKED, `${file}:${at} is known but its error is not marked`);
      if (row.kind === 'unknown') assert.doesNotMatch(text, /unsent\(|refusal\(|markSettled/, `${file}:${at} is unknown work but marked known`);
    }
    assert.deepEqual(mine.filter(row => !used.has(row)).map(row => row.site), [], `${file}: rows no longer in the code`);
  }
});

test('refusals before send are known outcomes: the quit after them is clean; a command sent and unanswered stays unknown', async () => {
  const server = await startTestDaemon();
  const {daemon} = server.running, bridge = await daemon.bridge.instance(), seen = [];
  const run = (command, route) => daemon.boundary.awaited(() => bridge.sendCommandToExtension(command, route)).then(() => 'ok', error => error.code ?? error.message);
  // The organization command with no route, a command the union refuses, and one that waits out a connection.
  seen.push(await run({method: 'Aux.memorySpace', params: {}}, {}));
  seen.push(await run({method: 'Aux.memorySpace', params: {spaceId: 'x'}}, {accountId: 0, profileId: 'Default', browserMode: 'default'}));
  seen.push(await run({method: 'Aux.listTabs', params: {}}, {accountId: 0, profileId: 'Default', browserMode: 'default', timeoutMs: 30}));
  // Aborted before anything was sent.
  const controller = new AbortController();
  controller.abort(new Error('the chat stopped'));
  seen.push(await run({method: 'Aux.listTabs', params: {}}, {accountId: 0, profileId: 'Default', browserMode: 'default', signal: controller.signal}));
  await server.close();
  assert.deepEqual(seen, Array(4).fill('AUX_BROWSER_ACTION_UNAVAILABLE'));
  assert.doesNotMatch(server.stages.join('\n'), /broker\.failed|budget\.exhausted/, server.stages.join('\n'));
});
