// One browser, one daemon and as many worker lifetimes as a test wants, for the whole-worker tests.
import type {Route} from '../bridge.ts';
import {startWorker} from '../main.ts';
import {counter, EXTENSION_ID, fakeBrowser, fakeClock, fakeDaemon, settle} from './fakes.ts';

export const ROUTE: Route = {accountId: 7, profileId: 'profile-1', browserMode: 'default'};
/** One of the extension's own pages, as the browser names its sender; `PAGE` is a web page's content script. */
export const OWN_PAGE = {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/aux-chat.html`, origin: `chrome-extension://${EXTENSION_ID}`};
export const PAGE = (tabId: number) => ({id: EXTENSION_ID, tab: {id: tabId, windowId: 1}});

export function world() {
  const browser = fakeBrowser();
  const server = fakeDaemon();
  const uuid = counter();
  const warnings: string[] = [];
  /** What the worker writes to its console for a person debugging it (the opt-in trace among it). */
  const infos: string[] = [];
  let time = 1_000_000;
  browser.addTab({id: 1, active: true});
  browser.addTab({id: 2});

  /** Starts one worker lifetime. */
  function boot() {
    const clock = fakeClock(time);
    const life = browser.wake();
    const worker = startWorker({
      chrome: life.chrome,
      daemon: server.daemon,
      openSocket: () => server.openSocket(),
      now: clock.now,
      timer: clock.timer,
      uuid,
      isServiceWorker: true,
      warn: (message, detail) => void warnings.push(`${message}: ${detail}`),
      info: message => void infos.push(message),
      config: {lassoErrorMarker: undefined, notificationIcon: 'icon.png', agentGroupTitle: 'Agent Tabs'},
      userAgent: 'test-agent',
    });
    const listenersAtReturn = life.listenerCount();
    const socket = () => server.connection()!;
    /** Runs one bridge command as the daemon would, resolving with the worker's reply. */
    const command = async (id: number, method: string, params: object, windowId?: number) => {
      socket().receive({method: 'runCommand', id, route: windowId === undefined ? ROUTE : {...ROUTE, windowId}, command: {method, params}});
      await settle();
      return socket().sent.find(frame => frame.id === id && frame.method === undefined);
    };
    /** The browser stops the worker: nothing of this lifetime runs again. */
    const kill = () => {
      time = clock.now();
      const dying = server.connection();
      if (dying) {
        dying.onclose = dying.onmessage = null;
        dying.close();
      }
    };
    return {...life, worker, clock, command, kill, listenersAtReturn, socket};
  }
  return {browser, server, boot, warnings, infos};
}

