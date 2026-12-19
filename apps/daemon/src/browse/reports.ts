import {securityLine} from './security.ts';
import {MIN_BUDGET, type Snapshots, type SnapshotPage} from './snapshot.ts';

export interface ReportPage extends SnapshotPage {
  closed?: boolean;
  targetClosed?: boolean;
  /** Destination URL when an openTab/goto timed out before committing off `about:blank`. */
  pendingUrl?: string | undefined;
  /** The browser world opened or adopted this target. Existing targets can also be owned by the chat. */
  readonly openedHere: boolean;
  cdp: {auxActs: number};
  title(): Promise<string>;
  inWorld<T>(fn: (...args: never[]) => unknown, arg?: unknown): Promise<T>;
  waitForLoadState(state: 'domcontentloaded', options: {timeout: number}): Promise<unknown>;
  /** The HTTP status the page's document was served with; 0 when unknown. */
  documentStatus?(): number;
}
export interface ReportGlobals {page: ReportPage | null; tabs: ReportPage[]}
export interface Before {page: ReportPage | null; url: string; tabs: Map<string, ReportPage>; acts: number; snapshots: number}

/** How many tabs one step opens before the report warns. */
export const OPENED_WARNING = 6;
const LOAD_WAIT_MS = 3000, CHANGE_MS = 3000, SECOND_LOOK_MS = 120, CHANGE_LIMITS = {bytes: 4000, edits: 120};
/** Kept of a result's room for the reports' own lines when a snapshot is printed among them. */
const REPORT_ROOM = 600;
const within = <T>(work: Promise<T>, ms: number) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms).unref())]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** In-page probe: waits up to `ms` for any DOM mutation (or exits early once one fires) so `changeLine` avoids
 * sleeping the full 250 ms when an async change lands quickly and skips a redundant second snapshot when nothing changed. */
function waitForDomChange(_script: unknown, {ms}: {ms: number}): Promise<boolean> {
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (mutated: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      observer.disconnect();
      resolve(mutated);
    };
    const observer = new MutationObserver(() => finish(true));
    const timer = setTimeout(() => finish(false), ms);
    try {
      observer.observe(document, {subtree: true, childList: true, characterData: true, attributes: true});
    } catch {
      finish(true);
    }
  });
}

export function createReports(snapshots: Snapshots, {security = securityLine}: {security?: typeof securityLine} = {}) {
  /** What the step started with. */
  function observe(globals: ReportGlobals): Before {
    const page = globals.page;
    return {page, url: page?.url() ?? '', tabs: new Map(globals.tabs.map(tab => [tab.targetId, tab])), acts: page?.cdp.auxActs ?? 0, snapshots: page ? snapshots.count(page.targetId) : 0};
  }

  /** The change report (5): only for the page the step started on, at the same address, acted on, not snapshotted, and seen
   * before. `room` is what the step's result has left, in bytes. */
  async function changeLine(globals: ReportGlobals, before: Before, room: number): Promise<string | undefined> {
    const page = globals.page;
    if (!page || page !== before.page || page.url() !== before.url || page.cdp.auxActs === before.acts || snapshots.count(page.targetId) !== before.snapshots) return undefined;
    if (!snapshots.lastView(page)) return undefined;
    try {
      // `seen`: the line carries the page as read, which becomes what the model last saw only once the line is the answer
      // (a read that outlasts the wait finishes unseen).
      const report = await within((async () => {
        let change = await snapshots.changeSince(page, CHANGE_LIMITS);
        if (change?.diff && !change.diff.added && !change.diff.removed) {
          let shouldRecheck = true;
          if (typeof page.inWorld === 'function') {
            const mutated = await page.inWorld<boolean>(waitForDomChange as never, {ms: SECOND_LOOK_MS}).catch(() => undefined);
            if (mutated === false) shouldRecheck = false;
            else if (mutated === undefined) await sleep(SECOND_LOOK_MS);
          } else {
            await sleep(SECOND_LOOK_MS);
          }
          if (shouldRecheck) change = await snapshots.changeSince(page, CHANGE_LIMITS);
        }
        if (!change) return undefined;
        // Too much for a diff: the page as it was just read, a snapshot the model can act on, where the result has room for
        // one; asking for another call threw this read away.
        if (!change.diff) return room - REPORT_ROOM < MIN_BUDGET ? {line: 'The page changed a lot after this step. Take a snapshot to read it.'}
          : {line: `The page changed a lot after this step; this is the page now.\n${change.shown(room - REPORT_ROOM)}`, seen: change.commit};
        if (!change.diff.added && !change.diff.removed) return {line: 'No visible change on the page yet after this step.'};
        return {line: `The page changed (+${change.diff.added} -${change.diff.removed} lines; "+" new, "-" gone):\n${change.diff.text}`, seen: change.commit};
      })(), CHANGE_MS);
      report?.seen?.();
      return report?.line;
    } catch (error) {
      return `Aux could not read what this step changed (${error instanceof Error ? error.message : String(error)}). Take a snapshot to check it.`;
    }
  }

  /** The step report (4): each line `[Aux] …`. */
  async function stepLines(globals: ReportGlobals, before: Before, failed: boolean, signal?: AbortSignal): Promise<string[]> {
    const lines: string[] = [], page = globals.page, moved = !!page && !!before.page && (page !== before.page || page.url() !== before.url);
    if (page && moved) {
      await within(page.waitForLoadState('domcontentloaded', {timeout: LOAD_WAIT_MS}), LOAD_WAIT_MS + 100).catch(() => undefined);
      const title = await within(page.title(), 1000).catch(() => '') || page.url();
      // The HTTP status its document was served with: a server's own "Page not found" is a 404 page, not a failed step.
      const status = page.documentStatus?.() ?? 0;
      lines.push(`Page: ${title} — ${page.url()}${page === before.page ? ` (was ${before.url})` : ''}${status >= 400 ? ` — HTTP ${status}` : ''}`);
    }
    const now = new Map(globals.tabs.map(tab => [tab.targetId, tab]));
    const added = [...now].filter(([id]) => !before.tabs.has(id));
    for (const [id, tab] of added) {
      const currentUrl = tab.url();
      const shownUrl = currentUrl && currentUrl !== 'about:blank' ? currentUrl
        : tab.pendingUrl ? `about:blank (loading ${tab.pendingUrl})` : 'about:blank';
      lines.push(`${tab.openedHere ? 'Opened' : 'Attached'} tab: ${shownUrl} (targetId ${id})`);
    }
    const opened = added.filter(([, tab]) => tab.openedHere).length;
    if (opened >= OPENED_WARNING) lines.push(`This step opened ${opened} tabs. Close the ones you no longer need with closeTab(page).`);
    const closed = [...before.tabs.values()].filter(tab => tab.targetClosed).length;
    if (closed) lines.push(closed === 1 ? 'Closed a tab.' : `Closed ${closed} tabs.`);
    // A security check (6), when the page moved or the step failed.
    if (page && !page.closed && (moved || failed)) {
      const check = await security(page, {signal}).catch(() => undefined);
      if (check) lines.push(check);
    }
    return lines.map(line => `[Aux] ${line}`);
  }

  /** Both reports for a finished step, in order; nothing for a stopped one, and never a failure. */
  async function after(globals: ReportGlobals, before: Before, signal?: AbortSignal, {failed = false, room = Infinity}: {failed?: boolean; room?: number} = {}): Promise<string[]> {
    if (signal?.aborted) return [];
    try {
      const change = await changeLine(globals, before, room);
      return [...change ? [`[Aux] ${change}`] : [], ...await stepLines(globals, before, failed, signal)];
    } catch {
      return [];
    }
  }
  return {observe, after};
}
