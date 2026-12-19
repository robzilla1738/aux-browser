import type {DownloadItem, FilenameSuggestion, Tab} from './chrome.ts';
import {isReadable, meansNothing, proposalRequest, splitName, suggestion} from './download-names.ts';

export const ENABLED_KEY = 'aux.smartDownloadNames.v1';
export const PROPOSAL_LIMIT_MS = 15_000;

export type DownloadsDeps = {
  extensionId: string;
  isEnabled(): Promise<boolean>;
  /** Synchronous cached switch state when known; `undefined` falls back to async `isEnabled()`. */
  isEnabledSync?(): boolean | undefined;
  /** The account and profile to ask for; rejects when the profile has none. */
  ids(): Promise<{accountId: number; profileId: string}>;
  tabs(): Promise<Tab[]>;
  /** A tab's visible text. */
  visibleText(tabId: number): Promise<string>;
  mutate(path: string, input: object): Promise<unknown>;
  uuid(): string;
  timer(fire: () => void, ms: number): () => void;
};

/** Whether a download item qualifies for smart naming at all (pure synchronous check, zero IPC). */
export function qualifiesForNaming(item: DownloadItem, extensionId: string): boolean {
  return !item.incognito && item.byExtensionId !== extensionId && meansNothing(splitName(item.filename).stem);
}

/** Resolves with the suggestion for a download, or undefined to leave the browser's own name. Never rejects. */
export function createDownloadNamer(deps: DownloadsDeps) {
  async function propose(item: DownloadItem): Promise<FilenameSuggestion | undefined> {
    if (!qualifiesForNaming(item, deps.extensionId)) return undefined;
    if (!(await deps.isEnabled())) return undefined;
    const {accountId, profileId} = await deps.ids();
    const address = item.finalUrl ?? item.url;
    const tabs = address !== undefined || item.referrer !== undefined ? await deps.tabs() : [];
    const shows = tabs.find(tab => tab.url !== undefined && tab.url === address);
    const page = tabs.find(tab => tab.url !== undefined && tab.url === item.referrer) ?? shows;
    const excerpt = page && page === shows && page.id !== undefined && isReadable(item.mime) ? await deps.visibleText(page.id).catch(() => undefined) : undefined;
    if (!(await deps.isEnabled())) return undefined;
    const requestId = deps.uuid();
    const request = proposalRequest({accountId, profileId, requestId}, {
      filename: item.filename,
      ...(item.mime === undefined ? {} : {mime: item.mime}),
      ...(address === undefined ? {} : {url: address}),
      ...(item.referrer === undefined ? {} : {referrer: item.referrer}),
      ...(page?.title ? {pageTitle: page.title} : {}),
      ...(excerpt ? {excerpt} : {}),
    });
    const reply = await new Promise<unknown>((resolve, reject) => {
      const cancel = deps.timer(() => {
        deps.mutate('models.downloadNameCancel', {accountId, requestId, profileId}).catch(() => {});
        reject(new Error('The name proposal took too long.'));
      }, PROPOSAL_LIMIT_MS);
      deps.mutate('models.downloadNameProposal', request).then(resolve, reject).finally(cancel);
    });
    return (await deps.isEnabled()) ? suggestion(item.filename, reply) : undefined;
  }

  const name = (item: DownloadItem): Promise<FilenameSuggestion | undefined> => propose(item).catch(() => undefined);
  /** `chrome.downloads.onDeterminingFilename` handler: returns `false` synchronously whenever the download does not
   * qualify or smart naming is known off, avoiding Chromium's async filename-determination hold and storage IPCs. */
  const handle = (item: DownloadItem, suggest: (suggestion?: FilenameSuggestion) => void): boolean => {
    if (!qualifiesForNaming(item, deps.extensionId) || deps.isEnabledSync?.() === false) {
      suggest();
      return false;
    }
    void name(item).then(suggest);
    return true;
  };
  return Object.assign(name, {handle});
}
