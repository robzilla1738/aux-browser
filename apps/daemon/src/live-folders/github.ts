import {cleanItems, githubQuery, type GitHubSource, type LiveItem} from '../../../shared/live-folder.ts';
import {discard, freshFor, readBody, retryAfter, send, statusError, USER_AGENT, type Reach} from './http.ts';
import {FetchError, type SourceDriver} from './source.ts';

const API = 'https://api.github.com';
export const GITHUB_SIGN_IN = 'Sign in to GitHub: run gh auth login in Terminal, or add a token in Settings › Live folders.';

const headersFor = (token: string) => ({
  accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', authorization: `Bearer ${token}`, 'user-agent': USER_AGENT,
});

async function json(response: Response, reach: Reach, url: string): Promise<Record<string, unknown>> {
  const body = await readBody(response, reach, url, 'GitHub’s answer is larger than 10 MB.');
  try {
    const value = JSON.parse(new TextDecoder().decode(body));
    return value && typeof value === 'object' ? value : {};
  } catch {
    if (!response.ok) return {};
    throw new FetchError('server', 'GitHub sent an answer Aux couldn’t read.');
  }
}

/** What a GitHub answer that isn't 2xx or 304 means for the folder, in GitHub's own words where it gives them. */
async function githubError(response: Response, reach: Reach, url: string): Promise<FetchError> {
  const {status, headers} = response;
  if (status === 401) {
    discard(response);
    return new FetchError('auth', 'GitHub didn’t accept the sign-in. Run gh auth login again, or save a new token in Settings › Live folders.');
  }
  if (status !== 403 && status !== 422 && status !== 429) return statusError(response, url);
  const body = await json(response, reach, url).catch(() => ({} as Record<string, unknown>));
  const errors = Array.isArray(body.errors) ? body.errors as {message?: unknown}[] : [];
  const message = [errors[0]?.message, body.message].find(value => typeof value === 'string' && value.trim()) as string | undefined;
  if (status === 422) return new FetchError('invalid', `GitHub couldn’t run this search${message ? `: ${message}` : '.'}`);
  // The primary limit (none left until x-ratelimit-reset, epoch seconds) or a secondary one (Retry-After).
  const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
  const wait = headers.get('x-ratelimit-remaining') === '0' && reset > 0 ? Math.max(0, reset - Date.now()) : retryAfter(headers.get('retry-after'));
  if (status === 429 || wait !== undefined) return new FetchError('rate-limited', 'GitHub asked Aux to search less often for now.', wait);
  return new FetchError('auth', `GitHub refused this search${message ? `: ${message}` : '.'}`);
}

/** The `rel="next"` address of a Link header, when it is GitHub's API (the token goes nowhere else). */
function nextPage(link: string | null): string | undefined {
  for (const part of link?.split(',') ?? []) {
    const [target = '', ...params] = part.split(';'), url = /^\s*<(.*)>\s*$/.exec(target)?.[1];
    const rel = params.map(param => param.split('=')).find(([name]) => name?.trim().toLowerCase() === 'rel')?.[1]?.trim().replace(/^"|"$/g, '');
    if (url?.startsWith(`${API}/`) && rel?.toLowerCase().split(/\s+/).includes('next')) return url;
  }
  return undefined;
}

const itemOf = (result: Record<string, unknown>): LiveItem => ({
  key: typeof result.node_id === 'string' ? result.node_id : '',
  title: typeof result.title === 'string' ? result.title : '',
  url: typeof result.html_url === 'string' ? result.html_url : '',
  version: typeof result.updated_at === 'string' ? Date.parse(result.updated_at) : 0,
});

export const githubDriver: SourceDriver<GitHubSource> = {
  kind: 'github',
  everyMs: 5 * 60_000,
  async fetch(source, context) {
    const token = await context.githubToken({interactive: context.interactive});
    if (!token) throw new FetchError('auth', GITHUB_SIGN_IN);
    const headers = headersFor(token), {etag} = context.validators;
    let url: string | undefined = `${API}/search/issues?${new URLSearchParams({q: githubQuery(source), sort: 'updated', order: 'desc', per_page: '100'})}`;
    const first = await send(context, url, {...headers, ...etag ? {'if-none-match': etag} : {}});
    const fresh = freshFor(first.headers), freshMs = fresh ? {freshMs: fresh} : {};
    const newEtag = first.headers.get('etag') ?? undefined;
    if (first.status === 304) {
      discard(first);
      const kept = newEtag ?? etag;
      return {status: 'not-modified', ...kept ? {etag: kept} : {}, ...freshMs};
    }
    // Every page of the search (GitHub ends the Link chain at its last); one that fails fails the fetch.
    const items: LiveItem[] = [];
    for (let response = first; url;) {
      if (!response.ok) throw await githubError(response, context, url);
      const page = await json(response, context, url);
      if (Array.isArray(page.items)) items.push(...page.items.filter(result => result && typeof result === 'object').map(itemOf));
      url = nextPage(response.headers.get('link'));
      if (url) response = await send(context, url, headers);
    }
    return {status: 'ok', items: cleanItems(items), ...newEtag ? {etag: newEtag} : {}, ...freshMs};
  },
};

/** The GitHub login `token` signs in as, or null when GitHub doesn't accept it (Settings' connection line). */
export async function githubLogin(token: string, fetch: typeof globalThis.fetch, signal: AbortSignal): Promise<string | null> {
  const reach = {fetch, signal}, url = `${API}/user`, response = await send(reach, url, headersFor(token));
  if (response.status === 401) {
    discard(response);
    return null;
  }
  if (!response.ok) throw await githubError(response, reach, url);
  const {login} = await json(response, reach, url);
  return typeof login === 'string' && login ? login : null;
}
