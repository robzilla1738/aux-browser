import assert from 'node:assert/strict';
import test from 'node:test';
import {startTestDaemon} from '../../apps/daemon/test/helpers.mjs';
import {standInBrowser} from '../../apps/daemon/test/browser-standin.mjs';

test('a bound browser session exposes the browser API without other adapters', async t => {
  const server = await startTestDaemon();
  const browser = standInBrowser({});
  let session;
  t.after(async () => {
    await session?.dispose();
    browser.close();
    await server.close();
  });
  server.running.daemon.data.accounts.ensureProfileAccount({profileId: 'Default', profileIndex: 0, profilePath: '/Profiles/Default'});
  await browser.connect(server, await server.token());
  const {createBoundCdp} = await server.bundle.loadBrowser();
  const {createReplSession} = await server.bundle.loadRepl();
  const tab = await createBoundCdp({bridge: server.running.daemon.bridge, accountId: 0, profileId: 'Default', chatId: 'adapters', windowId: 7});
  session = await createReplSession({tab});
  const result = await session.run('console.log(typeof openTab, typeof snapshot, typeof notion, typeof imagegen)');
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(result.content[0].text.trim(), 'function function undefined undefined');
});
