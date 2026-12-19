import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDaemon} from '../platform/daemon.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import {startWorker} from './main.ts';
import {counter, fakeBrowser, fakeClock, fakeDaemon} from './testing/fakes.ts';

const PROFILE = '4a75a5ce-0000-4000-8000-000000000001';

function registry(bindings: Record<string, number>, accounts: number[]) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    ensureProfileAccount(context: Record<string, unknown>) {
      calls.push(context);
      const profileId = String(context.profileId);
      if (!(profileId in bindings)) {
        const id = Math.max(...accounts) + 1;
        accounts.push(id);
        bindings[profileId] = id;
      }
      const id = bindings[profileId]!;
      return {id, name: 'Local Account', provider: 'anonymous', mode: 'local', authStatus: 'active', analyticsId: 'a', createdAt: 1, incarnationId: 'i'};
    },
    /** What the CLI expects: the account the registry binds this profile to. */
    accountOf: (profileId: string) => bindings[profileId],
  };
}

async function registeredRoute(context: Record<string, unknown>, daemonRegistry: ReturnType<typeof registry>) {
  const browser = fakeBrowser();
  browser.profile = context;
  const server = fakeDaemon();
  const clock = fakeClock();
  const life = browser.wake();
  // The daemon's HTTP side, as the shared client calls it.
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
    if (url.pathname === '/auth/daemon/challenge') return json({challenge: 'c', challengeId: 'id', proof: `proof:${url.searchParams.get('nonce')}:c`});
    if (url.pathname === '/auth/daemon/session') return json({access_token: 'token', expiresInSeconds: 86_400, token_type: 'AuxDaemonSessionToken'});
    if (url.pathname === '/auth/daemon/verify') return json({ok: true});
    if (url.pathname === '/extension-bridge') return json({connected: false, connectionCount: 0});
    if (url.pathname === '/trpc/accounts.ensureProfileAccount') return json({result: {data: daemonRegistry.ensureProfileAccount(JSON.parse(String(init?.body)))}});
    if (url.pathname === '/trpc/settings.get') return json({result: {data: {}}});
    return json({error: {code: 'NOT_FOUND', message: 'API not found'}}, 404);
  }) as typeof globalThis.fetch;
  startWorker({
    chrome: life.chrome,
    daemon: createDaemon(life.chrome as unknown as Pick<AuxChrome, 'auxAccount' | 'storage'>, {fetch, now: clock.now, wait: ms => new Promise<void>(resolve => clock.timer(resolve, ms)), localStorage: undefined, nonce: () => 'n'}),
    openSocket: () => server.openSocket(),
    now: clock.now,
    timer: clock.timer,
    uuid: counter(),
    isServiceWorker: true,
    warn: () => {},
    config: {lassoErrorMarker: undefined, notificationIcon: 'icon.png', agentGroupTitle: 'Agent Tabs'},
    userAgent: 'test',
  });
  await clock.advance(1_000);
  const register = server.sockets.flatMap(socket => socket.sent).find(frame => frame.method === 'register');
  return register?.route as {accountId: number; profileId: string; browserMode: string} | undefined;
}

/** A profile context exactly as 12c point 27 lists its fields; no bindingVersion, no chromiumProfileId. */
const nativeContext = (extra: Record<string, unknown> = {}) => ({
  profileId: PROFILE,
  profilePath: '/Users/me/Library/Application Support/Aux/Profile 1',
  isRegularProfile: true,
  isOffTheRecord: false,
  cookieBindingEpoch: 'e1',
  browserContextId: 'bc1',
  cookieRestoreEpoch: 'r1',
  cookieRestorePending: false,
  profileIndex: 1,
  hasAccountSession: false,
  accountAuthPaused: false,
  ...extra,
});

test('a profile the registry binds to account 0 registers as account 0 and its own profile id', async () => {
  const daemon = registry({[PROFILE]: 0, other: 0}, [0]);
  assert.deepEqual(await registeredRoute(nativeContext({boundAccountId: 0}), daemon), {accountId: 0, profileId: PROFILE, browserMode: 'default'});
  assert.equal(daemon.accountOf(PROFILE), 0, "the CLI's binding: the same account");
  // What the client sends the daemon to resolve it: the profile's own id, and only fields the daemon's schema has.
  assert.deepEqual(Object.keys(daemon.calls[0]!).sort(), ['boundAccountId', 'profileId', 'profileIndex', 'profilePath']);
});

test("with no boundAccountId at all, the daemon's registry still decides the account", async () => {
  const daemon = registry({[PROFILE]: 0}, [0]);
  assert.deepEqual(await registeredRoute(nativeContext(), daemon), {accountId: 0, profileId: PROFILE, browserMode: 'default'});
});

test("when the browser's boundAccountId disagrees with the registry, the registry wins: the route matches what the CLI looks for", async () => {
  const daemon = registry({[PROFILE]: 0}, [0, 3]);
  assert.deepEqual((await registeredRoute(nativeContext({boundAccountId: 3}), daemon))?.accountId, 0);
});
