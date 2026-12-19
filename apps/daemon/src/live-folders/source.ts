import type {FoundFeed, LiveItem, LiveSource} from '../../../shared/live-folder.ts';

/** Why a fetch failed, as the folder's state shows it. `retryAfterMs`: the source asked to be left alone that long. */
export type FetchFailure = 'offline' | 'not-found' | 'gone' | 'auth' | 'rate-limited' | 'invalid' | 'server';
export class FetchError extends Error {
  readonly failure: FetchFailure;
  readonly retryAfterMs: number | undefined;
  constructor(failure: FetchFailure, message: string, retryAfterMs?: number) {
    super(message);
    this.failure = failure;
    this.retryAfterMs = retryAfterMs;
  }
}

/** What the last good fetch left for the next one to send back: the validators (ETag, Last-Modified). */
export type Validators = {etag?: string; lastModified?: string};

/** A fetch's answer. `not-modified`: nothing changed since `validators` (304). `ok`: the items as listed now, in the
 * source's order (newest first), with the source's own title when it has one. Both carry the validators to send next time
 * and how long the source says its answer stays fresh (`freshMs`, from Cache-Control max-age, Expires or a feed's `ttl`).
 * `movedTo`: the source moved for good (301, 308, or a page's feed): the folder follows it from now on. `feeds`: the feeds
 * the page at the source's address names, when the items came from the first of them. */
export type FetchResult =
  | ({status: 'not-modified'; freshMs?: number; movedTo?: string} & Validators)
  | ({status: 'ok'; items: LiveItem[]; title?: string; freshMs?: number; movedTo?: string; feeds?: FoundFeed[]} & Validators);

export type FetchContext = {
  validators: Validators;
  signal: AbortSignal;
  /** `fetch` as the daemon makes requests (tests pass a stand-in). */
  fetch: typeof globalThis.fetch;
  /** A GitHub token for `api.github.com`, or null when Aux has none (no GitHub CLI sign-in, no token saved). `interactive`:
   * the person asked (Refresh, a new folder), so a 1Password reference may ask 1Password; background checks never do. */
  githubToken(options: {interactive: boolean}): Promise<string | null>;
  interactive: boolean;
};

export interface SourceDriver<S extends LiveSource = LiveSource> {
  kind: S['kind'];
  /** How often a source is checked when it says nothing of its own; a source's `freshMs` may only lengthen it. */
  everyMs: number;
  fetch(source: S, context: FetchContext): Promise<FetchResult>;
}
