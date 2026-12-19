import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {contextLedgerStore, contextStores} from '../context-awareness/stores.ts';
import {neutralizePromptInjectionSyntax, scrubUrl} from './context-helpers.ts';
import {collapseAdjacentByBlobId, contextAwarenessSearchQuerySchema, createDwellFolder, evidenceExcerpt, isBrowserApp, kindLabel, namesSource, normalizeIdentity,
  recallTerms, relevance, resolveCredentialDomain, selectPassages, snippetWindow, stayKey, termForms, termPosition, uniquePassages, type EventRow, type Identity,
  type Passages} from './helpers.ts';

const PAGE = 256, CANDIDATES = 60_000, READ_BATCH = 64, CONTENT_BUDGET = 64 * 2 ** 20, PREVIEW_BUDGET = 8 * 2 ** 20, LARGE = 100_000, HOUR = 3_600_000;
const SNIPPET = 300, DEFAULT_MAX_BYTES = 12_288, STAY_ROWS = 401, BROWSING_CONCURRENCY = 6;
async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, worker));
  return results;
}
const INLINE_KINDS = new Set(['keyboard.text_input', 'selection.changed', 'screen.ocr']);
const BROWSER_BUNDLES = new Set(['com.google.Chrome', 'com.apple.Safari', 'org.mozilla.firefox', 'company.thebrowser.Browser', 'com.microsoft.edgemac', 'com.brave.Browser',
  'com.vivaldi.Vivaldi', 'com.operasoftware.Opera']);
export const EXTENSION_UNAVAILABLE = 'Aux needs a live browser connection to search history.';
const CONTEXT_AWARENESS_DISABLED = 'Context Awareness is off. Turn it on in Settings › Context Awareness to read captured history.';
const NOT_CONNECTED = /extension (?:disconnected|(?:is )?not connected)/i;

type Query = {queries?: string[]; from?: number; to?: number; app?: string; domain?: string; limit: number; offset: number};
type Row = Record<string, any> & {type: 'event' | 'summary' | 'visit'};
type Scope = {row: EventRow & {shape?: string | null; bundleId?: string | null}; passages?: Passages; named: boolean};
const pad = (value: number) => String(value).padStart(2, '0');
const stamp = (ms: number) => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const rowAt = (row: Row) => row.type === 'event' ? row.occurredAt : row.type === 'summary' ? row.windowTo : row.at;

export function createHistorySearch(daemon: Daemon, bindings: Bindings, {now: clock = Date.now}: {now?: () => number} = {}) {
  let parts: {stores: ReturnType<typeof contextStores>; ledger: Record<string, any>} | undefined;
  const made = () => parts ??= (() => {
    const stores = contextStores(daemon, bindings);
    return {stores, ledger: contextLedgerStore(stores, bindings, {})};
  })();
  const {ContextAwarenessEventTable: events, ContextAwarenessBlobTable: blobs} = bindings.stores.contextWrite.tables as Record<string, any>;
  const op = bindings.stores.contextWrite.operators as Record<string, any>;
  const selectEvents = (accountId: number) => (bindings.ledgerDb(accountId) as any).select({id: events.id, occurredAt: events.occurredAt, source: events.source, kind: events.kind,
    appName: events.appName, bundleId: events.bundleId, windowTitle: events.windowTitle, url: events.url, domain: events.domain, blobId: events.blobId,
    shape: op.sql`json_extract(${events.payload}, '$.shape')`, axMode: op.sql`json_extract(${events.payload}, '$.axMode')`, submitted: op.sql`json_extract(${events.payload}, '$.submitted')`,
    contentBytes: op.sql`coalesce(${blobs.redactedBytes}, 0)`, targetId: op.sql`json_extract(${events.target}, '$.targetId')`}).from(events).leftJoin(blobs, op.eq(blobs.id, events.blobId));
  const readable = (accountId: number) => (bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean} | undefined)?.enabled === true;
  const epochOf = (accountId: number) => made().stores.write.getDeletionEpoch(accountId);

  /** 7.6's `structuralFilter`: the range on the event's time, the app as a substring, the domain exactly (or, with an app, a
   * native capture of a non-browser with no domain). */
  const structural = (query: Query) => op.and(query.from === undefined ? undefined : op.gte(events.occurredAt, query.from), query.to === undefined ? undefined : op.lte(events.occurredAt, query.to),
    query.app ? op.like(events.appName, `%${query.app}%`) : undefined,
    query.domain ? (query.app ? op.or(op.eq(events.domain, query.domain), op.and(op.isNull(events.domain), op.inArray(events.source, ['mac_ax', 'win_uia']), op.notInArray(events.bundleId, [...BROWSER_BUNDLES])))
      : op.eq(events.domain, query.domain)) : undefined);

  /** The text a row is matched and quoted from: its projection's prose, else its text. */
  const textOf = (projection: {prose?: string; text?: string} | undefined) => projection ? (projection.prose || projection.text || '') : '';

  async function scanHistory(accountId: number, query: Query, {terms, alternatives, identities}: {terms: string[]; alternatives: string[][]; identities: Identity[]},
    reader: any) {
    const out: Record<string, unknown>[] = [], scopes = new Map<string, Scope>(), fold = createDwellFolder(out), budget = terms.length ? CONTENT_BUDGET : PREVIEW_BUDGET;
    /** Rows, newest first, collapsed, read 64 at a time, matched and folded into stays. */
    const scan = async (found: Scope['row'][], into: ReturnType<typeof createDwellFolder>) => {
      const rows = collapseAdjacentByBlobId(found.map(row => ({...row, submitted: Number(row.submitted ?? 0)})));
      for (let start = 0; start < rows.length; start += READ_BATCH) {
        const batch = rows.slice(start, start + READ_BATCH);
        await reader.read(batch, budget);
        for (const row of batch) {
          const projection = reader.project(row), text = textOf(projection);
          if (!terms.length) {
            scopes.set(row.id, {row, named: false});
            into(row, {content: text, score: 0});
            continue;
          }
          const named = namesSource(row.windowTitle ?? '', row.appName ?? '', {identities});
          const metadata = [row.appName, row.windowTitle, row.url].filter(Boolean).join(' ');
          // A title that names the thing looked for drops its own terms from what the text must hold.
          const wanted = named ? alternatives.map(list => list.filter(term => termPosition(row.windowTitle ?? '', term) < 0)).filter(list => list.length) : alternatives;
          const passages = text ? selectPassages(text, wanted.length ? wanted : alternatives, metadata, named) : undefined;
          if (passages?.spans.length && passages.spans.some(span => span.score > 0 || named)) {
            const best = Math.max(...passages.spans.map(span => span.score));
            const excerpt = INLINE_KINDS.has(row.kind) ? text : evidenceExcerpt(passages, SNIPPET);
            scopes.set(row.id, {row, passages, named});
            into(row, {content: INLINE_KINDS.has(row.kind) ? excerpt : (snippetWindow(text, terms) ?? excerpt), score: best});
            continue;
          }
          // Metadata alone counts only when the title names the thing looked for.
          const whole = Math.max(0, ...alternatives.map(list => relevance(text, metadata, list, named, false))) / 4;
          if (whole > 0) {
            const inText = terms.some(term => termPosition(text, term) >= 0);
            scopes.set(row.id, {row, named});
            into(row, {content: snippetWindow(text, terms) ?? '', score: whole, ...!inText && text.length <= LARGE ? {chromeOnly: true} : {}});
            continue;
          }
          into(row);
        }
      }
    };
    const inRange = structural(query), newestFirst = [op.desc(events.occurredAt), op.desc(events.id)];
    // The title-and-URL pass (7.6): rows whose title or address holds a term are scanned before the pages, so a long
    // history that runs out of budget or time has still read the ones most likely meant. Each term looks among its share
    // of the newest rows; title matches first, then newest first, 256 in all. They are stays of their own.
    const first = new Set<string>();
    if (terms.length) {
      const share = Math.max(PAGE, Math.floor(CANDIDATES / terms.length)), held = new Map<string, {row: Scope['row']; title: boolean}>();
      const oldest = selectEvents(accountId).where(inRange).orderBy(...newestFirst).limit(1).offset(share - 1).all()[0] as Scope['row'] | undefined;
      const within = oldest ? op.or(op.gt(events.occurredAt, oldest.occurredAt), op.and(op.eq(events.occurredAt, oldest.occurredAt), op.gte(events.id, oldest.id))) : undefined;
      for (const term of terms) {
        const named = termForms(term).flatMap(form => [op.like(events.windowTitle, `%${form}%`), op.like(events.url, `%${form}%`)]);
        for (const row of selectEvents(accountId).where(op.and(inRange, within, op.or(...named))).orderBy(...newestFirst).limit(PAGE).all() as Scope['row'][]) {
          const title = termPosition(row.windowTitle ?? '', term) >= 0;
          if (title || termPosition(row.url ?? '', term) >= 0) held.set(row.id, {row, title: title || !!held.get(row.id)?.title});
        }
      }
      const chosen = [...held.values()].sort((a, b) => Number(b.title) - Number(a.title) || b.row.occurredAt - a.row.occurredAt || (a.row.id < b.row.id ? 1 : -1)).slice(0, PAGE).map(entry => entry.row);
      for (const row of chosen) first.add(row.id);
      await scan(chosen.sort((a, b) => b.occurredAt - a.occurredAt || (a.id < b.id ? 1 : -1)), createDwellFolder(out));
    }
    let scanned = 0, cursor: {at: number; id: string} | undefined, more = false, reachedTo: number | undefined;
    while (scanned < CANDIDATES && reader.active()) {
      const page = selectEvents(accountId).where(op.and(inRange, cursor ? op.or(op.lt(events.occurredAt, cursor.at), op.and(op.eq(events.occurredAt, cursor.at), op.lt(events.id, cursor.id))) : undefined))
        .orderBy(...newestFirst).limit(PAGE).all() as Scope['row'][];
      if (!page.length) break;
      scanned += page.length;
      cursor = {at: page.at(-1)!.occurredAt, id: page.at(-1)!.id};
      await scan(page.filter(row => !first.has(row.id)), fold);
      if (!terms.length && out.length >= query.offset + query.limit) {
        more = page.length === PAGE;
        if (more) reachedTo = cursor.at;
        break;
      }
      // Out of budget or time, rows went unread, the last page's too: more lies below.
      if (reader.limited) {
        more = true;
        reachedTo = cursor.at;
        break;
      }
      if (page.length < PAGE) break;
    }
    return {events: out, scopes, more, reachedTo};
  }

  /** The stay's evidence (7.6 `sourceEvidence`): each row of the stay within the window, its passages for the query, written
   * as `⟨e:<id>⟩ <time> <kind>` blocks; a passage shown before (`seen`) is not shown again. A stay of another app's window
   * that went through several addresses is several pages under one title, so only the anchor is read, marked partial; a
   * change capture whose full capture came before the window has it looked for up to an hour back, and it leads. */
  async function sourceEvidence(accountId: number, row: Row, scope: Scope, alternatives: string[][], to: number, share: number, seen: string[], reader: any) {
    const start = row.stay?.from ?? row.occurredAt, end = Math.max(row.occurredAt, Math.min(to, start + HOUR)), anchor = scope.row, key = stayKey(anchor);
    const sameWindow = op.and(op.eq(events.source, anchor.source), anchor.bundleId ? op.eq(events.bundleId, anchor.bundleId) : op.isNull(events.bundleId), op.eq(events.appName, anchor.appName),
      op.eq(events.windowTitle, anchor.windowTitle));
    const stayRows = (between: unknown, order: unknown) => (selectEvents(accountId).where(op.and(sameWindow, between)).orderBy(order).limit(STAY_ROWS).all() as Scope['row'][])
      .map(each => ({...each, submitted: Number(each.submitted ?? 0)})).filter(each => stayKey(each) === key && each.blobId);
    const change = (each: Scope['row']) => each.axMode === 'diffFromPrevious';
    let rows = stayRows(op.and(op.gte(events.occurredAt, start), op.lte(events.occurredAt, end)), op.asc(events.occurredAt));
    const partial = anchor.source !== 'aux_dom' && new Set(rows.map(each => each.url ?? '')).size > 1;
    if (partial) rows = rows.filter(each => each.id === anchor.id);
    const firstFull = rows.findIndex(each => !change(each));
    if (rows.some(change) && (firstFull < 0 || rows.slice(0, firstFull).some(change))) {
      const baseline = stayRows(op.and(op.gte(events.occurredAt, start - HOUR), op.lt(events.occurredAt, start)), op.desc(events.occurredAt)).find(each => !change(each) && (!partial || each.url === anchor.url));
      if (baseline) rows.unshift(baseline);
    }
    await reader.read(rows, CONTENT_BUDGET);
    const blocks: string[] = [], each = Math.max(1, Math.floor(share / Math.max(1, rows.length)));
    for (const one of rows) {
      const text = textOf(reader.project(one));
      if (!text) continue;
      const unique = uniquePassages(selectPassages(text, alternatives), seen);
      const excerpt = evidenceExcerpt(unique, each);
      if (excerpt) blocks.push(`⟨e:${one.id}⟩ ${stamp(one.occurredAt)} ${kindLabel(one.kind, !!one.submitted)}${change(one) ? ' changes' : ''}${partial ? ' (partial capture)' : ''}\n${excerpt}`);
    }
    return blocks.join('\n\n');
  }

  /** 7.5's `assembleHistoryEvidence`. */
  async function assembleHistoryEvidence(accountId: number, input: Record<string, unknown>, options: {deadline?: number; maxBytes?: number; signal?: AbortSignal} = {}) {
    const empty = {rows: [] as Row[], moreBelow: false};
    if (!readable(accountId)) return empty;
    const epoch = epochOf(accountId), query = contextAwarenessSearchQuerySchema.parse(input) as Query;
    const seenQueryKeys = new Set<string>();
    const queries = (query.queries ?? []).filter(entry => {
      const key = entry.trim().toLowerCase();
      if (!key || seenQueryKeys.has(key)) return false;
      seenQueryKeys.add(key);
      return true;
    });
    const alternatives = queries.map(text => recallTerms([text.replace(/(?<=\p{L})-(?=\p{L})/gu, ' ')]));
    const terms = [...new Set(alternatives.flat())];
    const identities: Identity[] = queries.map((text, index) => ({text: ` ${normalizeIdentity(text)} `, quoted: [...text.matchAll(/["“]([^"”]+)["”]/g)].map(match => normalizeIdentity(match[1]!)),
      terms: alternatives[index]!}));
    if (queries.length && !terms.length) return empty;
    const {stores, ledger} = made(), reader = stores.evidence.createEvidenceReader(accountId, options);
    const summaries = await ledger.listHistorySummaries(accountId, {from: query.from, to: query.to, app: query.app, domain: query.domain, limit: options.deadline === undefined ? 1000 : 128,
      ...options.deadline === undefined && terms.length ? {text: terms.flatMap(termForms).join(' ')} : {}}) as Record<string, any>[];
    const scan = await scanHistory(accountId, query, {terms, alternatives, identities}, reader);
    let rows: Row[] = [];
    for (const pointer of scan.events as Record<string, any>[]) {
      const scope = scan.scopes.get(pointer.id);
      const row: Row = {type: 'event', ...pointer, named: !!scope?.named, ...scope ? {stayKey: stayKey(scope.row)} : {}};
      if (terms.length && scope) {
        // The row reads at its own time; a stay that no longer holds it shrinks to it.
        row.occurredAt = scope.row.occurredAt;
        delete row.firstOccurredAt;
        if (row.stay && (row.occurredAt < row.stay.from || row.occurredAt > row.stay.to)) row.stay = {from: row.occurredAt, to: row.occurredAt};
      }
      rows.push(row);
    }
    for (const summary of summaries) {
      const body = cleanSummary(summary.body || summary.description || ''), metadata = `${summary.title ?? ''} ${summary.description ?? ''}`;
      const passages = terms.length ? selectPassages(body, alternatives, metadata) : undefined;
      if (terms.length && !passages?.spans.length) continue;
      rows.push({type: 'summary', id: summary.id, windowFrom: summary.windowFrom, windowTo: summary.windowTo, title: neutralizePromptInjectionSyntax(summary.title ?? ''),
        description: neutralizePromptInjectionSyntax(summary.description ?? ''), score: passages ? Math.max(0, ...passages.spans.map(span => span.score)) : 0, kind: summary.kind, passages});
    }
    const now = query.to ?? clock();
    if (terms.length) {
      const ranked = (row: Row) => (row.score ?? 0) + 4 / (1 + Math.max(0, now - rowAt(row)) / HOUR / 6);
      const evidenced = (row: Row) => row.type === 'summary' || (row.type === 'event' && (row.hasContent || (row.snippet && !row.chromeOnly)));
      rows.sort((a, b) => Number(!evidenced(a)) - Number(!evidenced(b)) || Number(!a.named) - Number(!b.named) || ranked(b) - ranked(a));
      const best = Math.max(0, ...rows.filter(evidenced).map(row => row.score ?? 0));
      const seen: string[] = [], kept: Row[] = [];
      for (const row of rows) {
        if (row.type !== 'visit' && (row.score ?? 0) < best / 2 && !(row.type === 'event' && row.named)) continue;
        if (row.type === 'summary') {
          row.passages = uniquePassages(row.passages, seen);
          if (!row.passages.spans.length) continue;
        }
        const earlier = row.type === 'event' && row.hasContent && kept.find(other => other.type === 'event' && other.stayKey === row.stayKey && other.url === row.url && other.stay && row.stay
          && Math.max(other.stay.to, row.stay.to) - Math.min(other.stay.from, row.stay.from) <= HOUR);
        if (earlier) {
          earlier.stay = {from: Math.min(earlier.stay.from, row.stay.from), to: Math.max(earlier.stay.to, row.stay.to)};
          continue;
        }
        kept.push(row);
      }
      rows = kept;
    } else {
      rows.sort((a, b) => rowAt(b) - rowAt(a));
      const sixHours = rows.filter(row => row.type === 'summary' && row.kind === '6h');
      rows = rows.filter(row => !(row.type === 'summary' && row.kind === '10min' && sixHours.some(wide => wide.windowFrom <= row.windowFrom && row.windowTo <= wide.windowTo)));
    }
    const share = Math.max(800, Math.floor(((options.maxBytes ?? DEFAULT_MAX_BYTES) - 512) / Math.max(1, Math.min(rows.length, query.limit, 4))));
    const seenBySource = new Map<string, string[]>();
    for (let index = query.offset, counted = 0; index < rows.length && counted < query.limit;) {
      const row = rows[index]!;
      if (row.type === 'summary' && terms.length) row.evidence = evidenceExcerpt(row.passages, share);
      else if (row.type === 'event' && row.hasContent && terms.length && reader.active()) {
        const scope = scan.scopes.get(row.id);
        if (scope) {
          const key = [row.source, row.appName, row.url ?? row.windowTitle, row.kind, !!row.submitted].join('\n');
          const seen = seenBySource.get(key) ?? seenBySource.set(key, []).get(key)!;
          row.evidence = await sourceEvidence(accountId, row, scope, alternatives, query.to ?? clock(), share, seen, reader) || undefined;
          if (!row.evidence) delete row.evidence;
          if (row.evidence && row.snippet && seen.some(known => known.includes(row.snippet.replace(/^…|…$/g, '').trim()))) row.snippet = '';
          if (!row.snippet && !row.evidence && !row.chromeOnly) {
            rows.splice(index, 1);
            continue;
          }
        }
      }
      for (const field of ['passages', 'named', 'stayKey']) delete row[field];
      index++;
      counted++;
    }
    for (const row of rows) for (const field of ['passages', 'named', 'stayKey']) delete row[field];
    if (!readable(accountId) || epochOf(accountId) !== epoch || options.signal?.aborted) return empty;
    return {rows, moreBelow: scan.more || summaries.length >= (options.deadline === undefined ? 1000 : 128), ...scan.more && scan.reachedTo !== undefined ? {nextTo: scan.reachedTo} : {}};
  }

  /** A summary's body as passages are picked from it: its "Relevant prior context" removed, other headings dropped (fenced
   * code kept), look-alike tags neutralised. */
  const cleanSummary = (body: string) => {
    let fence = false, skipping = false;
    const lines: string[] = [];
    for (const line of body.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      if (!fence && /^#{2,3}\s/.test(line)) {
        skipping = /^#{2,3}\s+Relevant prior context\s*$/i.test(line);
        continue;
      }
      if (!skipping) lines.push(line);
    }
    return neutralizePromptInjectionSyntax(lines.join('\n').trim());
  };

  /** The browser's history for the queries, as visit rows by URL, and how far back it reached (tools/web.mjs). */
  async function browsingVisits(search: (params: Record<string, unknown>) => Promise<{url: string; title: string; lastVisitTime: number; visitCount: number}[]>, queries: string[],
    range: {from?: number; to?: number}, domain: string | undefined, wanted: number) {
    const visits = new Map<string, Row>(), maxResults = Math.min(wanted, 200), monthAgo = new Date(clock());
    monthAgo.setMonth(monthAgo.getMonth() - 1);
    const uniqueQueries = queries.length ? [...new Set(queries.map(query => query.trim().toLowerCase()).filter(Boolean))] : [''];
    const pages = await mapConcurrent(uniqueQueries.length ? uniqueQueries : [''], BROWSING_CONCURRENCY, query => search({query, startTime: range.from ?? monthAgo.getTime(), endTime: range.to, maxResults}));
    let oldest: number | undefined;
    for (const page of pages) if (page.length >= maxResults) oldest = Math.max(oldest ?? -Infinity, Math.min(...page.map(item => item.lastVisitTime)) - 1);
    for (const item of pages.flat()) {
      if ((oldest !== undefined && item.lastVisitTime <= oldest) || !/^https?:\/\//i.test(item.url)) continue;
      const url = scrubUrl(item.url);
      if (domain && resolveCredentialDomain(url)?.preferredDomain !== domain) continue;
      const known = visits.get(url);
      if (!known || known.at < item.lastVisitTime) visits.set(url, {type: 'visit', at: item.lastVisitTime, url, title: neutralizePromptInjectionSyntax(item.title || url), visitCount: item.visitCount});
    }
    return {visits, truncated: pages.some(page => page.length >= maxResults), oldest};
  }

  /** `history_search` (tools/web.mjs, Aux's own), with D18: a bound bridge's "not connected" is the extension not connected. */
  /** `maxBytes`: the turn's result budget for the chat's model, which the evidence is shared out of (12,288 bytes without one). */
  async function search(accountId: number, input: Record<string, any>, searchBrowsingHistory: Parameters<typeof browsingVisits>[0], {maxBytes}: {maxBytes?: number} = {}) {
    const {queries: given, from, to, app, domain, limit = 20, offset = 0} = input, history = made().stores.history;
    const isReadable = readable(accountId), epoch = isReadable ? epochOf(accountId) : 0;
    const range = contextAwarenessSearchQuerySchema.pick({from: true, to: true}).parse({from, to}) as {from?: number; to?: number};
    if (range.from !== undefined && range.to !== undefined && range.from > range.to) throw Error('from must be earlier than or equal to to');
    const preferred = domain ? resolveCredentialDomain(domain)?.preferredDomain : undefined;
    if (domain && !preferred) throw Error(`not a domain: ${domain}`);
    const queries = [...new Set((given as string[] | undefined)?.map(query => query.trim().toLowerCase()).filter(Boolean) ?? [])];
    const evidence: {rows: Row[]; moreBelow: boolean; nextTo?: number} = isReadable ? await assembleHistoryEvidence(accountId, {...queries.length ? {queries} : {}, ...range, ...app ? {app} : {}, ...preferred ? {domain: preferred} : {}, limit, offset}, maxBytes ? {maxBytes} : {})
      : {rows: [], moreBelow: false};
    const notBrowser = app !== undefined && !isBrowserApp(app);
    let rows = evidence.rows, unavailable = '', truncated = false, oldest: number | undefined, visits = new Map<string, Row>();
    if (!isReadable || ((queries.length > 0 || preferred !== undefined) && !notBrowser)) {
      try {
        ({visits, truncated, oldest} = await browsingVisits(searchBrowsingHistory, queries, range, preferred, offset + limit * 2));
      } catch (error) {
        if (!NOT_CONNECTED.test(error instanceof Error ? error.message : String(error))) throw error;
        unavailable = EXTENSION_UNAVAILABLE;
      }
    }
    const current = isReadable && readable(accountId) && epochOf(accountId) === epoch;
    if (isReadable && !current) rows = [];
    const captured: Set<string> = current ? history.findCapturedUrls(accountId, [...visits.keys()], {from: range.from, to: range.to}) : new Set();
    rows.push(...[...visits.values()].filter(visit => !captured.has(visit.url)).sort((a, b) => b.at - a.at));
    if (!isReadable || queries.length === 0) rows.sort((a, b) => history.historyRowAt(b) - history.historyRowAt(a));
    const body = rows.length === 0 && unavailable ? unavailable : [history.formatHistorySearch(rows, {limit, contextAwareness: current, moreBelow: (current && evidence.moreBelow) || truncated,
      offset: current && queries.length > 0 ? offset : undefined, nextTo: evidence.nextTo !== undefined && current ? Math.max(evidence.nextTo, oldest ?? -Infinity) : oldest}), unavailable].filter(Boolean).join('\n');
    const items = rows.slice(offset, offset + limit).flatMap(row => row.type === 'visit' ? [{url: row.url, title: row.title, lastVisitTime: row.at}]
      : row.type === 'event' && row.url ? [{url: row.url, title: row.windowTitle, lastVisitTime: row.occurredAt}] : []);
    return {text: body, details: {items}};
  }

  /** `history_read` (tools/web.mjs); `maxBytes` as for `search` (30,720 bytes without one). */
  async function read(accountId: number, input: Record<string, unknown>, {maxBytes}: {maxBytes?: number} = {}) {
    if (!readable(accountId)) return {text: CONTEXT_AWARENESS_DISABLED, details: null};
    const {stores} = made(), events = await stores.evidence.readContextAwarenessEvents(accountId, input, maxBytes ? {maxBytes} : {});
    return {text: readable(accountId) ? stores.history.formatHistoryRead(events) : CONTEXT_AWARENESS_DISABLED, details: null};
  }

  return {assembleHistoryEvidence, search, read, readable};
}
export type HistorySearch = ReturnType<typeof createHistorySearch>;
