import {randomUUID} from 'node:crypto';
import type {AgentMessage, AgentTool} from '@earendil-works/pi-agent-core';
import type {ChatSession} from './session.ts';
import {researchSection} from '../prompts/background.ts';
import {citationExcerpt, rankPassages, sourceCharsFor, type SourcePage} from '../browse/source-page.ts';

export const RESEARCH_TEXT = Object.freeze({
  window: 'Open Research from an attached Aux browser window, or save a Brave Search key in Settings › Agent to research without one.',
  provider: 'Connect your own provider or an eligible plan in Settings > Models.',
  model: 'The selected provider model is unavailable. Check Settings > Models.',
  search: 'Browser search is unavailable in this build.',
  available: 'Uses your web search and your selected provider. Site permission or a search challenge may still be required.',
  unavailable: 'Research is unavailable.',
  changed: 'The research account, model or browser window changed. Submit again.',
  query: 'Enter a research query of up to 65,536 characters.',
});
export const QUERY_LIMIT = 65_536;
/** The pages each search reads and the further searches a run may make after its first (agent-engine.md "Research"), at
 * least these, and more for a model with room to read them (`researchScale`). */
export const PAGES_PER_SEARCH = 4, FOLLOW_UPS = 3;
/** A run's reach from the model's context window: a page and a half per 48K tokens (4 to 10 pages a search) and a further
 * search per 64K (3 to 8). A 128K model reads 4 pages and searches 3 more times; a 1M one 10 and 8. */
export function researchScale(contextWindow: number | undefined): {pages: number; followUps: number} {
  const window = contextWindow && contextWindow > 0 ? contextWindow : 128_000;
  return {pages: Math.min(10, Math.max(PAGES_PER_SEARCH, Math.floor(window / 32_000))), followUps: Math.min(8, Math.max(FOLLOW_UPS, Math.floor(window / 64_000)))};
}

type Binding = {profileId?: unknown; windowId?: unknown; anchorTargetId?: unknown; browserMode?: unknown};
type Model = {provider?: string; modelId?: string} | null | undefined;
export type Capability = {available: true; provider: string; modelId: string; search: 'google-browser' | 'brave'; reason: string} | {available: false; reason: string};

export interface ResearchHost {
  /** The account's guard values (created time, incarnation), or undefined when it is gone. */
  account(accountId: number): unknown;
  /** The account a profile is bound to. */
  accountOfProfile(profileId: string): number | undefined;
  /** The model the provider manager resolves for this provider and id, or undefined. */
  resolve(accountId: number, provider: string, modelId: string): Promise<{provider: string; id: string} | undefined>;
  /** The chat's record now: its model and its browser binding. */
  chat(accountId: number, chatId: string): {model?: Model; browserBinding?: Binding | null} | undefined;
  /** The connection the profile's browser route goes over now, if any. */
  route(accountId: number, profileId: string): string | undefined;
  /** The account's saved Brave Search key: with one, Research searches Brave and reads pages over the network, so it runs
   * without a browser window too. */
  braveKey?(accountId: number): Promise<string | undefined> | string | undefined;
}

const identity = (binding: Binding | null | undefined) => JSON.stringify([binding?.profileId, binding?.windowId, binding?.anchorTargetId, binding?.browserMode ?? 'default']);
const usable = (binding: Binding | null | undefined): binding is {profileId: string; windowId: number; anchorTargetId: string} =>
  typeof binding?.profileId === 'string' && !!binding.profileId && Number.isInteger(binding.windowId) && typeof binding.anchorTargetId === 'string' && !!binding.anchorTargetId;

/** `sessions.researchCapability`: whether research can run for this binding and model, and why not. Never throws. */
export async function researchCapability(host: ResearchHost, accountId: number, {browserBinding, model}: {browserBinding?: Binding | null | undefined; model?: Model}): Promise<Capability> {
  try {
    // Google is read in the chat's browser, so it needs a window; with a Brave key the run needs none.
    const brave = !!await host.braveKey?.(accountId), windowed = usable(browserBinding);
    if (!windowed && !brave) return {available: false, reason: RESEARCH_TEXT.window};
    // The profile's account guard, held for the check: the profile is this account's, before and after.
    const before = JSON.stringify(host.account(accountId));
    const profile = typeof browserBinding?.profileId === 'string' ? browserBinding.profileId : undefined;
    if (!host.account(accountId) || (profile !== undefined && host.accountOfProfile(profile) !== accountId)) return {available: false, reason: RESEARCH_TEXT.window};
    if (!model?.provider || !model.modelId || model.provider === 'aux') return {available: false, reason: RESEARCH_TEXT.provider};
    const resolved = await host.resolve(accountId, model.provider, model.modelId);
    if (!resolved || resolved.provider !== model.provider || resolved.id !== model.modelId) return {available: false, reason: RESEARCH_TEXT.model};
    if (JSON.stringify(host.account(accountId)) !== before || (profile !== undefined && host.accountOfProfile(profile) !== accountId)) return {available: false, reason: RESEARCH_TEXT.unavailable};
    return {available: true, provider: model.provider, modelId: model.modelId, search: brave ? 'brave' : 'google-browser', reason: RESEARCH_TEXT.available};
  } catch (error) {
    return {available: false, reason: (error as Error)?.message || RESEARCH_TEXT.unavailable};
  }
}

/** The research query, trimmed: 1 to 65,536 characters. */
export function researchQuery(research: {query?: unknown} | undefined): string {
  const query = typeof research?.query === 'string' ? research.query.trim() : '';
  if (!query || query.length > QUERY_LIMIT) throw new Error(RESEARCH_TEXT.query);
  return query;
}

type Source = {id: string; url: string; title: string};
const normal = (query: string) => query.trim().replace(/\s+/g, ' ').toLowerCase();
type SearchTool = AgentTool<any> & {
  readSource?(url: string, query: string, signal?: AbortSignal, maxChars?: number): Promise<SourcePage>;
};
type SearchHit = {source_id: string; url: string; title: string; publish_date?: string};
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};
/** The pages a search reads: in its ranking, one per publisher first so a comparison hears several, then the next-ranked. */
export function choosePages<T extends {url: string}>(hits: readonly T[], count = PAGES_PER_SEARCH): T[] {
  const hosts = new Set<string>(), first: T[] = [], rest: T[] = [];
  for (const hit of hits) (hosts.has(hostOf(hit.url)) ? rest : (hosts.add(hostOf(hit.url)), first)).push(hit);
  const chosen = new Set([...first, ...rest].slice(0, count));
  return hits.filter(hit => chosen.has(hit));
}

/** What a search past the run's last follow-up answers. */
export const researchFollowUpsUsed = (count: number) => `This research run has made its ${count} further searches. Answer from the pages read, and say what is still unverified.`;

/** The run's system section, from Aux's prompt texts (prompts/background.ts). */
export const researchSystem = (query: string, sources: readonly Source[], followUps: number) => researchSection(query, sources.map(source => source.id), followUps);

/** A research run of `agent` (the chat) for `message`, with the daemon's own search first. */
export async function runResearch(agent: ChatSession, message: Parameters<ChatSession['prompt']>[0], query: string, {check, capability}: {
  /** The account, model, binding and route against those at the start; throws RESEARCH_TEXT.changed. */
  check(): void;
  /** The capability once more, at the start. */
  capability(): Promise<Capability>;
}) {
  const search = agent.tools.find(tool => tool.name === 'websearch') as SearchTool | undefined;
  const fetchTool = agent.tools.find(tool => tool.name === 'webfetch');
  const contextWindow = (agent.model as {contextWindow?: number} | undefined)?.contextWindow;
  const {pages, followUps: allowedFollowUps} = researchScale(contextWindow);
  const pageChars = sourceCharsFor(contextWindow);
  const args = {objective: query, search_queries: [query]}, callId = `research-${randomUUID()}`;
  const sources = new Map<string, Source>();
  // Keep the full route, including its fragment. The tab deduplication key intentionally
  // discards fragments, which can point to completely different app documents here.
  const readPages = new Map<string, {version: string; url: string; title: string; blocks: NonNullable<SourcePage['blocks']>}>();
  const invalidate = (key: string) => {
    const old = readPages.get(key);
    if (old) for (const [alias, entry] of readPages) if (entry === old) readPages.delete(alias);
  };
  let observed: Awaited<ReturnType<AgentTool<any>['execute']>> | undefined, followUps = 0;
  /** A page read over the network (webfetch) when the chat has no browser to read it in, or the browser could not. */
  const fetchPage = async (id: string, hit: SearchHit, objective: string, signal?: AbortSignal): Promise<SourcePage> => {
    if (!fetchTool) throw new Error(RESEARCH_TEXT.search);
    const got = await fetchTool.execute(`${id}-${hit.source_id}`, {url: hit.url}, signal);
    const body = got.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').replace(/^<(?:webfetch-)?citation[^>]*>[^\n]*\n?/, '').trim();
    if (!body) throw new Error('The page had no text.');
    // A fetch can itself be a preview. Rank what arrived, but try the browser
    // afresh next time instead of assuming this was the entire rendered document.
    const blocks = body.split(/\n\s*\n/).map((text, index) => ({index, heading: '', text}));
    const title = (got.details as {title?: string} | undefined)?.title || hit.title;
    return {url: hit.url, title, passages: rankPassages(blocks, objective, pageChars)};
  };
  // The account's own web search (Brave with its key, else Google in the chat's browser), each page then read in the
  // browser, or over the network where there is none.
  const searchAndRead = async (id: string, terms: typeof args & {fresh?: boolean}, signal?: AbortSignal) => {
    check();
    const readSource = search?.readSource;
    if (!search || (!readSource && !fetchTool)) throw new Error(RESEARCH_TEXT.search);
    const found = await search.execute(id, terms, signal);
    const records = JSON.parse(found.content.find(part => part.type === 'text')?.text ?? '{}') as {results: SearchHit[]; session_id?: string};
    check();
    const reads = await Promise.all(choosePages(records.results, pages).map(async hit => {
      try {
        const key = new URL(hit.url).href;
        const version = JSON.stringify([hit.title, hit.publish_date]);
        const cached = readPages.get(key);
        if (!terms.fresh && cached?.version === version) {
          const {url, title, blocks} = cached;
          return {source_id: hit.source_id, title: title || hit.title, url, cached: true, passages: rankPassages(blocks, terms.objective, pageChars)};
        }
        invalidate(key);
        const page = await (readSource ? readSource(hit.url, terms.objective, signal, pageChars).catch(error => {
          if (!fetchTool || signal?.aborted) throw error;
          return fetchPage(id, hit, terms.objective, signal);
        }) : fetchPage(id, hit, terms.objective, signal));
        // Only readSourcePage returns reusable blocks, after validating the redirect
        // chain and matching the URL at extraction to the final live document.
        const destination = new URL(page.url).href;
        invalidate(destination);
        if (page.blocks?.length) {
          const entry = {version, url: page.url, title: page.title, blocks: page.blocks};
          readPages.set(key, entry);
          readPages.set(destination, entry);
        }
        return {source_id: hit.source_id, title: page.title || hit.title, url: page.url, passages: page.passages};
      } catch (error) {
        signal?.throwIfAborted();
        return {url: hit.url, title: hit.title, unavailable: (error as Error).message};
      }
    }));
    signal?.throwIfAborted();
    check();
    // Two search links can resolve to the same document in this batch. Give
    // each its source id but include identical evidence only once in the message.
    const citations: (Source & {excerpt: string})[] = [];
    const evidence = new Map<string, string>();
    const results = reads.map(page => {
      if (!page.passages?.length || !page.source_id) return page;
      const source = {id: page.source_id, title: page.title, url: page.url, excerpt: citationExcerpt(page.passages, terms.objective)};
      sources.set(source.id, source);
      citations.push(source);
      const key = JSON.stringify([page.url, page.passages]);
      const previous = evidence.get(key);
      if (previous) return {...page, passages: undefined, same_passages_as: previous};
      evidence.set(key, page.source_id);
      return page;
    });
    return {content: [{type: 'text' as const, text: JSON.stringify({session_id: records.session_id, results})}],
      details: {...found.details, sources: citations}};
  };
  // Further searches, each with its own objective and queries: the first search again answers with what it found.
  const own: AgentTool<any> | undefined = search && {...search,
    parameters: {...search.parameters, properties: {...search.parameters?.properties,
      fresh: {type: 'boolean', description: 'Read the sources again even if already opened in this research run.'}}},
    async execute(id, params, signal) {
    const given = params as typeof args & {fresh?: boolean}, asked = [given.objective, ...given.search_queries ?? []].map(value => normal(String(value ?? ''))).filter(Boolean);
    if (!observed) throw new Error(RESEARCH_TEXT.search);
    if (!given.fresh && asked.every(value => value === normal(query))) return observed;
    if (asked.some(value => value.length > QUERY_LIMIT)) throw new Error(RESEARCH_TEXT.query);
    if (followUps >= allowedFollowUps) throw new Error(researchFollowUpsUsed(allowedFollowUps));
    followUps++;
    return searchAndRead(id, given, signal);
  }};
  // The run searches with its own search and reads any result whole with webfetch.
  return agent.prompt(message, {
    tools: [...own ? [own] : [], ...fetchTool ? [fetchTool] : []],
    get system() {
      return researchSystem(query, [...sources.values()], allowedFollowUps);
    },
    check,
    prelude: async signal => {
      const now = await capability();
      if (!now.available) throw new Error(now.reason);
      if (!search) throw new Error(RESEARCH_TEXT.search);
      const model = agent.model, at = Date.now();
      const call = {role: 'assistant', content: [{type: 'toolCall', id: callId, name: 'websearch', arguments: args}], api: model.api, provider: model.provider, model: model.id,
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'toolUse', timestamp: at};
      let result: AgentMessage;
      try {
        observed = await searchAndRead(callId, args, signal);
        result = {role: 'toolResult', toolCallId: callId, toolName: 'websearch', content: observed.content, details: observed.details, isError: false, timestamp: Date.now()} as AgentMessage;
      } catch (error) {
        if (signal.aborted) throw error;
        result = {role: 'toolResult', toolCallId: callId, toolName: 'websearch', content: [{type: 'text', text: (error as Error).message}], isError: true, timestamp: Date.now()} as AgentMessage;
      }
      return [call as unknown as AgentMessage, result];
    },
    finish: answer => {
      if (!sources.size) return;
      const body = answer.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      const cited = new Set([...body.matchAll(/<citation\s+refs=["']([^"']+)["']/gi)].flatMap(match => match[1]!.split(',').map(id => id.trim())));
      const used = [...sources.values()].filter(source => cited.has(source.id));
      if (used.length) answer.content.push({type: 'text', text: `\n\nSources:\n${used.map(source => `- [${source.id}] ${source.title}: ${source.url}`).join('\n')}`});
    },
  }).finally(() => readPages.clear());
}

/** What the run holds to, taken at its start: the account, the chat's model, the binding's identity and the browser route. */
export function researchCheck(host: ResearchHost, accountId: number, chatId: string): () => void {
  const read = () => {
    const chat = host.chat(accountId, chatId), binding = chat?.browserBinding, profile = typeof binding?.profileId === 'string' ? binding.profileId : '';
    return JSON.stringify([host.account(accountId) ?? null, chat?.model?.provider, chat?.model?.modelId, identity(binding), profile ? host.route(accountId, profile) ?? null : null]);
  };
  const start = read();
  return () => {
    if (read() !== start) throw new Error(RESEARCH_TEXT.changed);
  };
}
