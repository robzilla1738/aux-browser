import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {ROUTE, standInBrowser} from './browser-standin.mjs';

test('a refused plain command (the browser-action context) is the browser\'s own answer, and the quit stays clean', async () => {
  const browser = standInBrowser(), server = await startTestDaemon();
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const answer = browser.answer;
  browser.answer = async command => {
    if (command.method === 'Aux.getBrowserActionContext') throw new Error('The native browser profile binding changed.');
    return answer(command);
  };
  await assert.rejects(server.running.daemon.bridge.runCommand({method: 'Aux.listTabs', params: {}}, ROUTE), /profile binding changed/);
  browser.close();
  await server.close();
  const stages = server.stages.join('\n');
  assert.doesNotMatch(stages, /broker\.failed|budget\.exhausted/, stages);
});
