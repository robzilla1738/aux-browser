
import {AsyncLocalStorage} from 'node:async_hooks';

// Only the owner-entered Live tool invocation opts in. Model turns keep the full settle window.
const directInput = new AsyncLocalStorage<() => void>();
export function checkDirectInput() {
  const check = directInput.getStore();
  check?.();
  return !!check;
}
export const withDirectInput = <T>(check: () => void, run: () => T) => directInput.run(check, run);

export interface PageProbes {
  url(): Promise<string>;
  /** Starts counting the page's (and its frames') network requests; `pending()` is how many are open. */
  trackRequests(): {started(): number; pending(): number; stop(): void; waitIdle?(ms: number, signal?: AbortSignal): Promise<void>};
  /** Resolves when a main-frame navigation starts, `false` if the tab closed; never resolves otherwise. */
  navigation(): {happened(): boolean; closed(): boolean; stop(): void};
  domReady(signal: AbortSignal): Promise<void>;
  documentInteractive(signal: AbortSignal): Promise<void>;
  /** How much of the visible text changed since the last call, as a share of it (0 to 1). */
  mutationShare(): Promise<number>;
  /** Optional single-RT combined `domReady` + initial `mutationShare` probe. */
  readyAndMutationShare?(signal: AbortSignal): Promise<{ready: boolean; share: number}>;
  /** Optional adaptive 1-RAF + MutationObserver quiet probe for non-animating same-document actions. */
  waitForQuiet?(maxMs: number, signal?: AbortSignal): Promise<boolean>;
  /** Whether a dialog the page opened holds it: nothing settles until the dialog is answered. */
  held?(): boolean;
  /** The action's explicit local postcondition, when it has one (such as a field holding the requested text). */
  outcome?(): Promise<boolean>;
  /** Optional single-RT confirmation that `outcome()` holds now and again after `delayMs`. */
  confirmOutcome?(delayMs: number): Promise<boolean>;
}
export interface Clock {
  now(): number;
  /** Resolves after `ms`; when `signal` is aborted first, resolves early and no time is counted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
export const SETTLE = Object.freeze({ceilingMs: 8000, domReadyMs: 2000, adaptiveFrameMs: 16, adaptiveModelMs: 40, requestStartMs: 150, requestsMs: 1200, spaDwellMs: 250, spaSettleMs: 750, plainSettleMs: 300,
  quietSampleMs: 50, quietWindowMs: 350, quietShare: 0.01, quietSamples: 2});

const realClock: Clock = {now: () => performance.now(), sleep: (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true});
})};
/** Whether `work` finished within `ms`; the wait stops as soon as it does. */
async function within<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, clock: Clock): Promise<boolean> {
  const stop = new AbortController();
  try {
    return await Promise.race([work(stop.signal).then(() => true), clock.sleep(ms, stop.signal).then(() => false)]);
  } finally {
    stop.abort();
  }
}

export interface SettleReport {
  navigated: boolean;
  urlChanged: boolean;
  closed: boolean;
  requests: number;
  quiet: boolean;
  ms: number;
  stages: string[];
}

/** Performs `action` and waits, in the spec's order, until the page is quiet or the 8 s ceiling is reached. */
export async function settleAfter(action: () => Promise<unknown>, page: PageProbes, clock: Clock = realClock): Promise<SettleReport> {
  const started = clock.now(), deadline = started + SETTLE.ceilingMs, left = () => Math.max(0, deadline - clock.now()), stages: string[] = [];
  const before = await page.url(), requests = page.trackRequests(), navigation = page.navigation();
  const closed = (): SettleReport => ({navigated: navigation.happened(), urlChanged: false, closed: true, requests: requests.started(), quiet: false, ms: clock.now() - started, stages: [...stages, 'closed']});
  try {
    await action();
    stages.push('action');
    if (navigation.closed()) return closed();
    if (page.held?.()) return {navigated: navigation.happened(), urlChanged: false, closed: false, requests: requests.started(), quiet: false, ms: clock.now() - started, stages: [...stages, 'dialog']};
    let ready: boolean;
    let firstShare: number | undefined;
    if (page.readyAndMutationShare) {
      let probe: {ready: boolean; share: number} | undefined;
      const done = await within(async signal => { probe = await page.readyAndMutationShare!(signal); }, Math.min(SETTLE.domReadyMs, left()), clock);
      ready = done && probe?.ready === true;
      firstShare = ready ? probe?.share : undefined;
    } else {
      ready = await within(signal => page.domReady(signal), Math.min(SETTLE.domReadyMs, left()), clock);
    }
    if (!ready) stages.push('dom-ready-timeout');
    const sameDocument = () => !navigation.closed() && !navigation.happened() && !requests.started() && !page.held?.();
    const firstQuiet = ready && sameDocument() && (firstShare !== undefined ? firstShare : await page.mutationShare()) < SETTLE.quietShare;
    const isDirect = Boolean(directInput.getStore());
    const outcomeDelay = SETTLE.adaptiveFrameMs;
    let outcomeReverted = false;
    if (ready && sameDocument() && left() >= outcomeDelay) {
      if (page.confirmOutcome) {
        if (await page.confirmOutcome(Math.min(outcomeDelay, left())) && await page.url() === before && sameDocument()) {
          return {navigated: false, urlChanged: false, closed: false, requests: 0, quiet: firstQuiet, ms: clock.now() - started, stages: [...stages, 'outcome']};
        }
        outcomeReverted = true;
      } else if (page.outcome && await page.outcome()) {
        // Give the page a rendering frame to accept or normalize the observed result.
        await clock.sleep(Math.min(outcomeDelay, left()));
        if (await page.outcome() && await page.url() === before && sameDocument()) {
          return {navigated: false, urlChanged: false, closed: false, requests: 0, quiet: firstQuiet, ms: clock.now() - started, stages: [...stages, 'outcome']};
        }
        outcomeReverted = true;
      }
    }
    // For a direct command we acknowledge dispatch, not completion of a workflow. Give a same-document
    // page one frame even if the action immediately mutated the DOM; navigations, URL changes,
    // network work, dialogs and explicit postconditions still use the settle path below.
    if (isDirect && ready && !page.outcome && !page.confirmOutcome && sameDocument()) {
      await clock.sleep(Math.min(SETTLE.adaptiveFrameMs, left()));
      if (sameDocument() && await page.url() === before && sameDocument()) {
        return {navigated: false, urlChanged: false, closed: false, requests: 0, quiet: firstQuiet, ms: clock.now() - started, stages: [...stages, firstQuiet ? 'quiet' : 'direct']};
      }
    }
    // Adaptive non-animating settle for normal REPL turns when the page is already ready and on the same document:
    // uses a short 40 ms window (catching ~30 ms timer dialogs, microtask fetches, and RAF effects) instead of the
    // old 150-350 ms fixed sleeps, and immediately falls through whenever navigation, URL change, network, dialog, or DOM mutations appear.
    if (!isDirect && ready && !outcomeReverted && sameDocument()) {
      const frameWait = Math.min(SETTLE.adaptiveModelMs, left());
      let adaptiveQuiet = false;
      if (page.waitForQuiet) {
        let probeQuiet = false;
        const done = await within(async signal => { probeQuiet = await page.waitForQuiet!(frameWait, signal); }, Math.min(SETTLE.requestStartMs, left()), clock);
        adaptiveQuiet = done && probeQuiet;
      } else {
        await clock.sleep(frameWait);
        adaptiveQuiet = firstQuiet && sameDocument() && await page.url() === before && sameDocument()
          && await page.mutationShare() < SETTLE.quietShare;
      }
      if (navigation.closed()) return closed();
      if (page.held?.()) return {navigated: navigation.happened(), urlChanged: false, closed: false, requests: requests.started(), quiet: false, ms: clock.now() - started, stages: [...stages, 'dialog']};
      if (adaptiveQuiet && sameDocument() && await page.url() === before && sameDocument()) {
        return {navigated: false, urlChanged: false, closed: false, requests: 0, quiet: true, ms: clock.now() - started, stages: [...stages, 'quiet']};
      }
    } else if (!sameDocument() || !ready || outcomeReverted) {
      const grace = Math.min(outcomeReverted ? SETTLE.requestStartMs : SETTLE.adaptiveModelMs, left());
      const elapsed = clock.now() - started;
      const wait = Math.max(0, grace - elapsed);
      if (wait > 0 && sameDocument()) await clock.sleep(wait);
    }
    if (requests.started()) {
      const until = Math.min(clock.now() + SETTLE.requestsMs, deadline);
      while (!navigation.closed() && requests.pending() && clock.now() < until) {
        const stepMs = Math.min(SETTLE.quietSampleMs, until - clock.now());
        if (requests.waitIdle) await within(signal => requests.waitIdle!(stepMs, signal), stepMs, clock);
        else await clock.sleep(stepMs);
      }
      stages.push('requests');
    }
    if (navigation.closed()) return closed();
    if (page.held?.()) return {navigated: navigation.happened(), urlChanged: false, closed: false, requests: requests.started(), quiet: false, ms: clock.now() - started, stages: [...stages, 'dialog']};
    const after = await page.url(), navigated = navigation.happened(), urlChanged = after !== before;
    const sameCalmDoc = !navigated && !urlChanged && !requests.started();
    const graceQuiet = sameCalmDoc && clock.now() - started >= SETTLE.adaptiveFrameMs && await page.mutationShare() < SETTLE.quietShare;
    if (firstQuiet && graceQuiet) {
      return {navigated, urlChanged, closed: false, requests: 0, quiet: true, ms: clock.now() - started, stages: [...stages, 'quiet']};
    }
    if (navigated) {
      await within(signal => page.documentInteractive(signal), left(), clock);
      stages.push('navigated');
    } else if (urlChanged) {
      await clock.sleep(Math.min(SETTLE.spaDwellMs, left()));
      stages.push('single-page');
    }
    // Quiet: two consecutive calm samples under 1% visible text mutation.
    // A synchronous DOM-mutating click already quiet after the frame check counts that sample as 1 of 2.
    const settleBudget = Math.min(navigated ? left() : urlChanged ? SETTLE.spaSettleMs : SETTLE.plainSettleMs, left());
    const quietUntil = Math.min(clock.now() + Math.max(settleBudget, SETTLE.quietWindowMs), deadline);
    let calm = !firstQuiet && graceQuiet ? 1 : 0, quiet = false;
    while (!navigation.closed() && clock.now() < quietUntil) {
      await clock.sleep(Math.min(SETTLE.quietSampleMs, quietUntil - clock.now()));
      calm = await page.mutationShare() < SETTLE.quietShare ? calm + 1 : 0;
      if (calm >= SETTLE.quietSamples) {
        quiet = true;
        break;
      }
    }
    if (navigation.closed()) return closed();
    stages.push(quiet ? 'quiet' : 'not-quiet');
    return {navigated, urlChanged, closed: false, requests: requests.started(), quiet, ms: clock.now() - started, stages};
  } finally {
    requests.stop();
    navigation.stop();
  }
}
