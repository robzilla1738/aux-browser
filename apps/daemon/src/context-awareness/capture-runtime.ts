import type {Bindings} from '../bindings.ts';
import {createBrowserCdp} from '../browser/browser-cdp.ts';
import type {Daemon} from '../daemon.ts';
import {liveSurfaces} from '../namespaces/ui-attention.ts';
import {BROWSER_BUNDLE_ID, createBrowserCapture, type BrowserCapture} from './capture.ts';
import {contextStores} from './stores.ts';

const made = new WeakMap<Daemon, BrowserCapture>();
/** Tracks daemons that have created a native Context Awareness observer manager so `reconcileContextAwareness`
 * can skip loading `computer/index.ts` (and the `tools` chunk) when capture is off and no observer exists. */
export const observerCreated = new WeakSet<Daemon>();
/** The daemon's browser capture, made once. */
export function browserCapture(daemon: Daemon, bindings: Bindings): BrowserCapture {
  let capture = made.get(daemon);
  if (capture) return capture;
  const {accounts} = daemon.data, stores = contextStores(daemon, bindings);
  const history: {isCaptureAllowed(accountId: number, options: {url?: string; typedText?: boolean; bundleId: string}): {allowed: boolean; reason?: string}} = stores.history;
  const write: {recordCapture(capture: unknown, options: {shouldCommit(): boolean}): Promise<{changed: boolean}>;
    recordContextAwarenessEvent(accountId: number, input: unknown, options: {shouldCommit(): boolean}): Promise<unknown>} = stores.write;
  capture = createBrowserCapture({
    connect: () => createBrowserCdp({sign: daemon.signWithInstallationKey}),
    isCurrent: (accountId, createdAt) => accounts.getCurrentAccountId() === accountId && accounts.getAccount(accountId)?.createdAt === createdAt,
    allowed: (accountId, options) => history.isCaptureAllowed(accountId, {...options, bundleId: BROWSER_BUNDLE_ID}),
    // Any account's chat tab record (2.2).
    agentOwned: targetId => accounts.allAccountIds().some(accountId => {
      try {
        return !!bindings.stateDb(accountId).$client.prepare('SELECT 1 FROM session_tabs WHERE target_id = ? LIMIT 1').get(targetId);
      } catch {
        return false;
      }
    }),
    // The extension's tab list: the active tab of the focused window (never an isolated Ghost pane).
    activeTab: async (accountId, timeoutMs) => {
      const reply = await daemon.bridge.runCommand({method: 'Aux.listTabs', params: {accountId}}, {accountId, browserMode: 'default'}, {timeoutMs}) as {items?: {targetId: string; active: boolean; focusedWindow?: boolean; ghost?: boolean}[]};
      return reply.items?.find(tab => tab.active && tab.focusedWindow && tab.ghost !== true)?.targetId;
    },
    recordCapture: (entry, shouldCommit) => write.recordCapture(entry, {shouldCommit}),
    recordEvent: (accountId, input, shouldCommit) => write.recordContextAwarenessEvent(accountId, input, {shouldCommit}),
    // The agent surfaces say when they have focus (the `uiAttention` namespace's reports).
    agentWindowFocused: accountId => liveSurfaces(daemon, accountId).some(surface => surface.focused),
    logger: daemon.logger,
  });
  made.set(daemon, capture);
  return capture;
}

/** Whether Context Awareness's capture is on for the account (1.1): the setting on and macOS (every account's plan allows it in Aux). */
const captureOn = (bindings: Bindings, accountId: number) => process.platform === 'darwin'
  && (bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean} | undefined)?.enabled === true;

/** `reconcileContextAwareness` (1.1): the setting off bumps the account's deletion epoch; for the current account capture
 * starts when on and stops otherwise; then the native helper reconciles. */
export async function reconcileContextAwareness(daemon: Daemon, bindings: Bindings, accountId = daemon.data.accounts.getCurrentAccountId()) {
  const {accounts} = daemon.data, capture = browserCapture(daemon, bindings), on = captureOn(bindings, accountId);
  if (!(bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean} | undefined)?.enabled) contextStores(daemon, bindings).write.bumpDeletionEpoch(accountId);
  const currentId = accounts.getCurrentAccountId();
  if (accountId === currentId) {
    const account = accounts.getAccount(accountId);
    if (on && account) capture.start(accountId, account.createdAt);
    else capture.stop();
  } else if (capture.account() !== undefined && capture.account() !== currentId) capture.stop();
  const currentOn = currentId === accountId ? on : captureOn(bindings, currentId);
  if (currentOn || observerCreated.has(daemon)) {
    observerCreated.add(daemon);
    await (await (await import('../computer/index.ts')).observerManager(daemon, bindings)).reconcile();
  }
}

/** `removeContextAwarenessAccount` (1): the native helper stopped for it, capture stopped if it is that account's, its
 * deletion epoch bumped, its evidence key cleared, its ledger closed. */
export async function removeContextAwarenessAccount(daemon: Daemon, bindings: Bindings, accountId: number) {
  const capture = browserCapture(daemon, bindings), stores = contextStores(daemon, bindings);
  if (observerCreated.has(daemon)) {
    const observer = await (await import('../computer/index.ts')).observerManager(daemon, bindings);
    if (observer.status(accountId).accountId === accountId) await observer.stop();
  }
  if (capture.account() === accountId) capture.stop();
  stores.write.bumpDeletionEpoch(accountId);
  stores.keys.clear(accountId);
  daemon.data.closeLedger(accountId);
}
