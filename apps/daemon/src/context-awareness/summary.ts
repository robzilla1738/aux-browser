
export const SUMMARY_TOOL = 'record_summary';
export const BODY_HEADINGS = ['## Memory summary', '### Relevant prior context', '### Important non-obvious context about the user', '## Recording summary'] as const;
export const NO_ENTITIES = 'None established.';

const text = (minLength: number, maxLength: number) => ({type: 'string', minLength, maxLength});
const list = (items: object, minItems: number, maxItems: number) => ({type: 'array', items, minItems, maxItems});

/** The tool's parameters (4.3), as JSON Schema for strict sampling; descriptions are added by Aux's prompt set. */
export const RECORD_SUMMARY_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'description', 'memorySummary', 'priorContext', 'userEntities', 'recordingSummary', 'apps', 'citations'],
  properties: {
    title: text(1, 120),
    description: list(text(1, 240), 1, 3),
    memorySummary: text(1, 4000),
    priorContext: text(1, 2000),
    userEntities: list(text(1, 300), 0, 30),
    recordingSummary: text(1, 6000),
    apps: list(text(1, 120), 0, 30),
    citations: list({type: 'object', additionalProperties: false, required: ['type', 'id'], properties: {type: {type: 'string', enum: ['event', 'summary']}, id: {type: 'string'}}}, 1, 80),
  },
} as const;

export class ContractError extends Error {
  override name = 'ContractError';
}

/** What a window's sources say about a cited id: an event's window title, app and kind, and URL; a summary's title. */
export type CitedSource = {type: 'event'; title?: string; appName?: string; kind?: string; url?: string} | {type: 'summary'; title: string};
export type Citation = {type: 'event'; id: string; title: string; url?: string} | {type: 'summary'; id: string; title: string};
export interface ResolvedSummary {title: string; description: string[]; body: string; apps: string[]; citations: Citation[]}

const isText = (value: unknown, min: number, max: number) => typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;
const textList = (value: unknown, min: number, max: number, each: number) => Array.isArray(value) && value.length >= min && value.length <= max && value.every(item => isText(item, 1, each));

/**
 * The record from the model's reply (4.3, "The contract"): exactly one `record_summary` call, valid against the table;
 * only citations of the window's type to its own sources, de-duplicated; the body under the four fixed headings. Anything
 * else is a `ContractError`.
 */
export function resolveOutput(calls: readonly {name: string; arguments: unknown}[], {kind, sources}: {kind: '10min' | '6h'; sources: ReadonlyMap<string, CitedSource>}): ResolvedSummary {
  const mine = calls.filter(call => call.name === SUMMARY_TOOL);
  if (mine.length !== 1 || calls.length !== 1) throw new ContractError(`expected exactly one ${SUMMARY_TOOL} call, got ${calls.length}`);
  const args = mine[0]!.arguments as Record<string, unknown>;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ContractError('the call has no arguments object');
  const allowed = Object.keys(RECORD_SUMMARY_PARAMETERS.properties);
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length) throw new ContractError(`unexpected fields: ${extra.join(', ')}`);
  const checks: [string, boolean][] = [
    ['title', isText(args.title, 1, 120)], ['description', textList(args.description, 1, 3, 240)], ['memorySummary', isText(args.memorySummary, 1, 4000)],
    ['priorContext', isText(args.priorContext, 1, 2000)], ['userEntities', textList(args.userEntities ?? [], 0, 30, 300)], ['recordingSummary', isText(args.recordingSummary, 1, 6000)],
    ['apps', textList(args.apps ?? [], 0, 30, 120)],
    ['citations', Array.isArray(args.citations) && args.citations.length >= 1 && args.citations.length <= 80
      && args.citations.every(item => item && typeof item === 'object' && ['event', 'summary'].includes((item as {type?: string}).type!) && typeof (item as {id?: unknown}).id === 'string')],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([field]) => field);
  if (bad.length) throw new ContractError(`invalid fields: ${bad.join(', ')}`);

  const want = kind === '10min' ? 'event' : 'summary', seen = new Set<string>(), citations: Citation[] = [];
  for (const {type, id} of args.citations as {type: string; id: string}[]) {
    const source = sources.get(id);
    if (type !== want || !source || source.type !== want) continue;
    const citation: Citation = source.type === 'event'
      ? {type: 'event', id, title: source.title || source.appName || source.kind || '', ...source.url ? {url: source.url} : {}}
      : {type: 'summary', id, title: source.title};
    const key = JSON.stringify([citation.type, citation.title, 'url' in citation ? citation.url ?? '' : '']);
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push(citation);
  }
  if (!citations.length) throw new ContractError('no resolvable citations');

  const entities = (args.userEntities as string[] | undefined ?? []).map(entity => `- ${entity.trim()}`).join('\n') || NO_ENTITIES;
  const sections = [String(args.memorySummary).trim(), String(args.priorContext).trim(), entities, String(args.recordingSummary).trim()];
  if (sections.some(section => BODY_HEADINGS.some(heading => section.split('\n').some(line => line.trim() === heading)))) throw new ContractError('a section contains a fixed heading');
  return {
    title: String(args.title).trim().replace(/\s+/g, ' '),
    description: (args.description as string[]).map(sentence => sentence.trim()),
    body: BODY_HEADINGS.map((heading, index) => `${heading}\n${sections[index]}`).join('\n\n'),
    apps: (args.apps as string[] | undefined ?? []).map(app => app.trim()),
    citations,
  };
}
