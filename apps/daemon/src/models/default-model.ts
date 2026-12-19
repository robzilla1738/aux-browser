// The default model (4.1a): the provider's most capable current general model, chosen from its list as it is now.
/** What models.dev says of a model that bears on the choice (vendor/aux-daemon/models/models-dev.mjs). */
export type PublicFacts = {releaseDate?: string; status?: string; supportsTools?: boolean; notChat?: boolean; cost?: {input: number}};
type Candidate = {id: string; name?: string; cost?: {input: number}; supportsTools?: boolean};
/** Words of an id or name that mark a preview, a model made for one job (deep research or deep thinking among them, slow by
 * design), or a variant sold for speed, in batches or at a special rate. A provider's `pro` flagship is a general model. */
const NOT_GENERAL = new Set(['preview', 'beta', 'alpha', 'exp', 'experimental', 'code', 'coder', 'codex', 'codestral', 'devstral', 'vision', 'pixtral', 'voxtral', 'audio', 'realtime', 'live', 'tts', 'speech',
  'whisper', 'image', 'video', 'search', 'research', 'deep', 'deepthink', 'deepresearch', 'guard', 'safeguard', 'moderation', 'embed', 'embedding', 'rerank', 'ocr', 'computer', 'customtools', 'batch', 'translate',
  'fast', 'highspeed', 'ultraspeed', 'contributor', 'free']);
/** Words that mark a provider's small tier, for a list that states no prices. */
const SMALL = new Set(['flash', 'flashx', 'lite', 'mini', 'nano', 'small', 'tiny', 'haiku', 'luna', 'air', 'airx', 'instant', 'micro']);
/** The family a plan's default comes from where its list has other makers' models too and no prices to choose by. */
const HOUSE: Readonly<Record<string, string>> = {'qwen-token-plan': 'qwen', 'qwen-token-plan-cn': 'qwen', 'qwen-token-plan-individual': 'qwen'};
const CURRENT_MS = 180 * 86_400_000;
const wordsOf = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/);
const hasWord = (model: Candidate, words: ReadonlySet<string>) => wordsOf(`${model.id} ${model.name ?? ''}`).some(word => words.has(word));
const isDated = (id: string) => wordsOf(id).some(word => /^\d{4,8}$/.test(word));

/** Whether a model is listed at all: not one models.dev says is no chat model (Google's deep-research agents, which answer
 * only through an `agent` field). A model it doesn't describe is listed. */
export const chats = (facts: PublicFacts | undefined) => !facts?.notChat;
/** A model models.dev marks deprecated: still listed for a choice by hand, labelled and after the rest, never chosen by
 * Aux (no default, /moa member or category candidate). */
export const isDeprecated = (facts: PublicFacts | undefined) => facts?.status === 'deprecated';

/** A provider's default model, from `models` in its display order. Left out: a model models.dev marks deprecated, beta or
 * alpha, or says is not a chat model; one that cannot call tools; one whose id or name says preview, one job or a speed
 * variant; and, while models.dev describes any of the rest, one it does not describe at all (a retired id drops out of
 * it). Of what is left, those released in the 180 days up to the newest; of those, the flagship: the one priced highest,
 * as a lab prices its most capable model highest; then the newer release, an alias before a dated snapshot, and the list's
 * order. A list with no prices (a plan) takes its house family's first model that is not a
 * small tier. With nothing left, the list's first. */
export function preferredDefault<T extends Candidate>(provider: string, models: readonly T[], described: (id: string) => PublicFacts | undefined): T | undefined {
  return chosen(provider, models, described) ?? models[0];
}

/** The models the rule above would choose, best first, up to `count`: the default, then the default of the rest, and so on.
 * It stops where none is left that the rule would choose, so it never ends on what it leaves out. */
export function preferredModels<T extends Candidate>(provider: string, models: readonly T[], described: (id: string) => PublicFacts | undefined, count: number): T[] {
  const picks: T[] = [];
  for (let rest = models; picks.length < count;) {
    const pick = chosen(provider, rest, described);
    if (!pick) break;
    picks.push(pick);
    rest = rest.filter(model => model !== pick);
  }
  return picks;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function preferredCliModels<T extends Candidate>(models: readonly T[], described: (id: string) => PublicFacts | undefined, count: number): T[] {
  if (!models.some(model => described(model.id))) return models.slice(0, 1);
  const priced = models.map((model): Candidate => {
    const cost = model.cost ?? described(model.id)?.cost;
    return {...model, ...(cost ? {cost} : {})};
  });
  return preferredModels('', priced, described, count).map(pick => models[priced.indexOf(pick)]!);
}

/** The default by the rule above, or undefined when the rule leaves out every model. */
function chosen<T extends Candidate>(provider: string, models: readonly T[], described: (id: string) => PublicFacts | undefined): T | undefined {
  const general = (model: T) => model.supportsTools !== false && !hasWord(model, NOT_GENERAL);
  const current = (facts: PublicFacts | undefined) => !!facts && !facts.notChat && !facts.status && facts.supportsTools !== false;
  const known = models.filter(model => current(described(model.id)) && general(model));
  const pool = known.length ? known : models.filter(model => !described(model.id) && general(model));
  const released = (model: T) => Date.parse(described(model.id)?.releaseDate ?? ''), newest = Math.max(...pool.map(released).filter(Number.isFinite));
  const recent = pool.filter(model => !(released(model) < newest - CURRENT_MS)), priced = recent.filter(model => (model.cost?.input ?? 0) > 0);
  if (!priced.length) {
    const house = recent.filter(model => model.id.slice(model.id.lastIndexOf('/') + 1).toLowerCase().startsWith(HOUSE[provider] ?? '')), own = house.length ? house : recent;
    return own.find(model => !hasWord(model, SMALL)) ?? own[0];
  }
  return priced.toSorted((a, b) => b.cost!.input - a.cost!.input || (released(b) || 0) - (released(a) || 0) || Number(isDated(a.id)) - Number(isDated(b.id)))[0];
}
