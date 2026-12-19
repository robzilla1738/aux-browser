// On-device Neural Web Filter ("Semantic Adblock") local rule store: per-account JSON file holding
// natural-language mute rules (global or per Space) alongside their locally cached bekko-embedding-v1-a8m
// sq8 vectors. Stored strictly locally under the account root; never synced or sent over the network.
import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export type NeuralFilterScope = 'global' | 'space';
export type NeuralFilterSensitivity = 'relaxed' | 'balanced' | 'strict';

export interface CachedRuleEmbedding {
  vectorSq8: string;
  scale: number;
  model: 'bekko-embedding-v1-a8m';
  textHash: string;
}

export interface NeuralFilterRule {
  id: string;
  /** Original natural-language mute rule (e.g. "Mute spoilers for Dune"). */
  text: string;
  /** Compact pill label derived from `text` (e.g. "spoilers for Dune"). */
  label: string;
  scope: NeuralFilterScope;
  spaceId?: string;
  enabled: boolean;
  /** Optional per-rule cosine similarity threshold override (0.2..0.95). */
  threshold?: number;
  /** Optional lowercase host allow-list (empty/omitted = all sites). */
  hosts?: string[];
  createdAt: string;
  updatedAt: string;
  /** Cached on-device embedding for the normalized rule topic. */
  embedding?: CachedRuleEmbedding;
}

export interface NeuralFilterState {
  version: 1;
  enabled: boolean;
  sensitivity: NeuralFilterSensitivity;
  rules: NeuralFilterRule[];
}

export interface PublicNeuralFilterRule {
  id: string;
  text: string;
  label: string;
  scope: NeuralFilterScope;
  spaceId?: string;
  enabled: boolean;
  threshold?: number;
  hosts?: string[];
  createdAt: string;
  updatedAt: string;
  hasEmbedding: boolean;
}

// Empirically calibrated for Aux's local `bekko-embedding-v1-a8m` 384-dim cosine space
// combined with exact/morphological lexical matching in `matcher.ts`.
export const SENSITIVITY_THRESHOLDS: Readonly<Record<NeuralFilterSensitivity, number>> = {
  strict: 0.30,
  balanced: 0.34,
  relaxed: 0.45,
};

const FEED_NOUN = '(?:posts?|tweets?|skeets?|threads?|videos?|shorts?|reels?|comments?|replies|articles?|stories|news|updates?|content|items?|anything|stuff|everything|things?|mentions?)';
const TOPIC_PREP = '(?:about|on|regarding|concerning|with|mentioning|containing|featuring|involving|discussing|covering|related\\s+to|from|by)';
const MUTE_COMMAND_PREFIX = new RegExp(
  `^(?:please\\s+)?(?:mute|hide|block|filter(?:\\s+out)?|skip|ignore|suppress|remove|silence|exclude|no(?:\\s+more)?|(?:don['’]?t|dont|do\\s+not|never|stop)\\s+(?:show(?:ing)?|display(?:ing)?|see(?:ing)?)(?:\\s+me)?)\\s+(?:all\\s+|any\\s+|more\\s+)?(?:(?:${FEED_NOUN}\\s+)?${TOPIC_PREP}\\s+)?`,
  'i',
);
const TOPIC_FRAME_PREFIX = new RegExp(`^(?:all\\s+|any\\s+)?${FEED_NOUN}\\s+${TOPIC_PREP}\\s+`, 'i');
const EARLY_FEED_FRAME = new RegExp(`^(?:\\S+\\s+){1,3}${FEED_NOUN}\\s+${TOPIC_PREP}\\s+(.+)$`, 'i');

/** Damerau-Levenshtein distance <= 1 check (single edit or adjacent transposition). */
export function isWithinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < lenA && j < lenB) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (lenA === lenB) {
      if (i + 1 < lenA && a[i] === b[j + 1] && a[i + 1] === b[j]) {
        i += 2;
        j += 2;
      } else {
        i++;
        j++;
      }
    } else if (lenA > lenB) {
      i++;
    } else {
      j++;
    }
  }
  return edits + (lenA - i) + (lenB - j) <= 1;
}

function trimTopicEdges(value: string): string {
  let out = value.trim().replace(/[.!?]+$/, '').trim();
  // Unwrap balanced outer quotes if the user typed e.g. Mute "Aux".
  if (out.length >= 4 && ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith('“') && out.endsWith('”')) || (out.startsWith("'") && out.endsWith("'")))) {
    out = out.slice(1, -1).trim().replace(/[.!?]+$/, '').trim();
  }
  return out;
}

/** Strips leading command verbs ("Mute ", "Hide posts about ") and early feed frames ("Must posts about ", "I hate seeing posts about ") so embeddings & labels match feed content directly. */
export function normalizeRuleTopic(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  let stripped = collapsed.replace(MUTE_COMMAND_PREFIX, '').trim();
  if (stripped === collapsed) {
    const framed = collapsed.replace(TOPIC_FRAME_PREFIX, '').trim();
    if (framed !== collapsed) {
      stripped = framed;
    } else {
      const earlyFrame = EARLY_FEED_FRAME.exec(collapsed);
      if (earlyFrame) stripped = earlyFrame[1]!.trim();
    }
  }
  const clean = trimTopicEdges(stripped);
  return clean.length >= 2 ? clean : trimTopicEdges(collapsed) || collapsed;
}

/** Compact label for the collapsed pill ("Muted · <label>"). */
export function ruleLabelOf(raw: string): string {
  const topic = normalizeRuleTopic(raw);
  return topic.length <= 44 ? topic : `${topic.slice(0, 43).trimEnd()}…`;
}

export function topicHashOf(text: string): string {
  return createHash('sha256').update(normalizeRuleTopic(text).toLowerCase()).digest('hex').slice(0, 24);
}

export function normalizeHosts(hosts: readonly string[] | undefined): string[] | undefined {
  if (!hosts?.length) return undefined;
  const clean = [...new Set(hosts.map(host => host.trim().toLowerCase().replace(/^www\./, '')).filter(Boolean))];
  return clean.length ? clean : undefined;
}

export function ruleMatchesHost(hosts: readonly string[] | undefined, host: string | undefined): boolean {
  if (!hosts?.length) return true;
  if (!host) return false;
  const target = host.trim().toLowerCase().replace(/^www\./, '');
  return hosts.some(allowed => target === allowed || target.endsWith(`.${allowed}`));
}

export function ruleAppliesTo(rule: NeuralFilterRule, spaceId: string | undefined, host: string | undefined): boolean {
  if (!rule.enabled) return false;
  if (rule.scope === 'space' && (!spaceId || rule.spaceId !== spaceId)) return false;
  return ruleMatchesHost(rule.hosts, host);
}

export function effectiveThreshold(rule: NeuralFilterRule, sensitivity: NeuralFilterSensitivity): number {
  const base = SENSITIVITY_THRESHOLDS[sensitivity] ?? SENSITIVITY_THRESHOLDS.balanced;
  if (typeof rule.threshold === 'number' && Number.isFinite(rule.threshold)) {
    return Math.min(0.95, Math.max(0.2, rule.threshold));
  }
  return base;
}

export const toPublicRule = (rule: NeuralFilterRule): PublicNeuralFilterRule => ({
  id: rule.id,
  text: rule.text,
  label: rule.label,
  scope: rule.scope,
  ...(rule.spaceId ? {spaceId: rule.spaceId} : {}),
  enabled: rule.enabled,
  ...(rule.threshold !== undefined ? {threshold: rule.threshold} : {}),
  ...(rule.hosts?.length ? {hosts: rule.hosts} : {}),
  createdAt: rule.createdAt,
  updatedAt: rule.updatedAt,
  hasEmbedding: Boolean(rule.embedding?.vectorSq8 && rule.embedding.textHash === topicHashOf(rule.text)),
});

const DEFAULT_STATE = (): NeuralFilterState => ({
  version: 1,
  enabled: true,
  sensitivity: 'balanced',
  rules: [],
});

function sanitizeState(raw: unknown): NeuralFilterState {
  if (!raw || typeof raw !== 'object') return DEFAULT_STATE();
  const data = raw as Partial<NeuralFilterState>;
  const sensitivity: NeuralFilterSensitivity =
    data.sensitivity === 'strict' || data.sensitivity === 'relaxed' || data.sensitivity === 'balanced'
      ? data.sensitivity
      : 'balanced';
  const rules: NeuralFilterRule[] = [];
  if (Array.isArray(data.rules)) {
    for (const item of data.rules) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Partial<NeuralFilterRule>;
      if (typeof candidate.id !== 'string' || !candidate.id || typeof candidate.text !== 'string' || !candidate.text.trim()) continue;
      const scope: NeuralFilterScope = candidate.scope === 'space' && typeof candidate.spaceId === 'string' && candidate.spaceId.trim() ? 'space' : 'global';
      const hosts = normalizeHosts(Array.isArray(candidate.hosts) ? candidate.hosts.filter((h): h is string => typeof h === 'string') : undefined);
      const trimmedText = candidate.text.trim();
      const emb = candidate.embedding;
      const expectedHash = topicHashOf(trimmedText);
      const validEmbedding: CachedRuleEmbedding | undefined =
        emb && typeof emb === 'object' && typeof emb.vectorSq8 === 'string' && emb.vectorSq8 && typeof emb.scale === 'number' && Number.isFinite(emb.scale) && emb.textHash === expectedHash
          ? {vectorSq8: emb.vectorSq8, scale: emb.scale, model: 'bekko-embedding-v1-a8m', textHash: emb.textHash}
          : undefined;
      rules.push({
        id: candidate.id,
        text: trimmedText,
        label: ruleLabelOf(trimmedText),
        scope,
        ...(scope === 'space' ? {spaceId: candidate.spaceId!.trim()} : {}),
        enabled: candidate.enabled !== false,
        ...(typeof candidate.threshold === 'number' && Number.isFinite(candidate.threshold) ? {threshold: Math.min(0.95, Math.max(0.2, candidate.threshold))} : {}),
        ...(hosts ? {hosts} : {}),
        createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : new Date(0).toISOString(),
        updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : new Date(0).toISOString(),
        ...(validEmbedding ? {embedding: validEmbedding} : {}),
      });
    }
  }
  return {version: 1, enabled: data.enabled !== false, sensitivity, rules};
}

export interface NeuralFilterStore {
  read(accountId: number): NeuralFilterState;
  setEnabled(accountId: number, enabled: boolean): NeuralFilterState;
  setSensitivity(accountId: number, sensitivity: NeuralFilterSensitivity): NeuralFilterState;
  addRule(accountId: number, input: {text: string; scope?: NeuralFilterScope | undefined; spaceId?: string | undefined; threshold?: number | undefined; hosts?: string[] | undefined}): {rule: NeuralFilterRule; state: NeuralFilterState};
  updateRule(accountId: number, input: {id: string; text?: string | undefined; enabled?: boolean | undefined; scope?: NeuralFilterScope | undefined; spaceId?: string | null | undefined; threshold?: number | null | undefined; hosts?: string[] | null | undefined}): {rule: NeuralFilterRule; state: NeuralFilterState};
  removeRule(accountId: number, id: string): {removed: boolean; state: NeuralFilterState};
  cacheEmbeddings(accountId: number, updates: ReadonlyMap<string, CachedRuleEmbedding>): NeuralFilterState;
}

export function createNeuralFilterStore({
  accountRoot,
  syncWrite = fn => fn(),
  now = () => new Date().toISOString(),
  makeId = randomUUID,
}: {
  accountRoot(accountId: number): string;
  syncWrite?: <T>(work: () => T) => T;
  now?: () => string;
  makeId?: () => string;
}): NeuralFilterStore {
  const fileOf = (accountId: number) => path.join(accountRoot(accountId), 'neural-filter.json');
  const cache = new Map<number, NeuralFilterState>();

  function load(accountId: number): NeuralFilterState {
    const cached = cache.get(accountId);
    if (cached) return cached;
    let state = DEFAULT_STATE();
    try {
      state = sanitizeState(JSON.parse(readFileSync(fileOf(accountId), 'utf8')));
    } catch {
      state = DEFAULT_STATE();
    }
    cache.set(accountId, state);
    return state;
  }

  function save(accountId: number, state: NeuralFilterState): NeuralFilterState {
    cache.set(accountId, state);
    const target = fileOf(accountId);
    syncWrite(() => {
      mkdirSync(path.dirname(target), {recursive: true});
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, {mode: 0o600});
      renameSync(temp, target);
    });
    return state;
  }

  return {
    read: load,
    setEnabled(accountId, enabled) {
      const state = load(accountId);
      return save(accountId, {...state, enabled});
    },
    setSensitivity(accountId, sensitivity) {
      const state = load(accountId);
      return save(accountId, {...state, sensitivity});
    },
    addRule(accountId, input) {
      const text = input.text.replace(/\s+/g, ' ').trim();
      if (!text) throw new Error('Mute rule text is required.');
      const state = load(accountId);
      const scope: NeuralFilterScope = input.scope === 'space' && input.spaceId?.trim() ? 'space' : 'global';
      const spaceId = scope === 'space' ? input.spaceId!.trim() : undefined;
      const hosts = normalizeHosts(input.hosts);
      const timestamp = now();
      const rule: NeuralFilterRule = {
        id: makeId(),
        text,
        label: ruleLabelOf(text),
        scope,
        ...(spaceId ? {spaceId} : {}),
        enabled: true,
        ...(typeof input.threshold === 'number' && Number.isFinite(input.threshold) ? {threshold: Math.min(0.95, Math.max(0.2, input.threshold))} : {}),
        ...(hosts ? {hosts} : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const next = save(accountId, {...state, rules: [...state.rules, rule]});
      return {rule, state: next};
    },
    updateRule(accountId, input) {
      const state = load(accountId);
      const index = state.rules.findIndex(rule => rule.id === input.id);
      if (index === -1) throw new Error('Mute rule not found.');
      const before = state.rules[index]!;
      const nextText = input.text !== undefined ? input.text.replace(/\s+/g, ' ').trim() : before.text;
      if (!nextText) throw new Error('Mute rule text cannot be empty.');
      const scope: NeuralFilterScope = input.scope ?? before.scope;
      const rawSpace = input.spaceId === null ? undefined : input.spaceId !== undefined ? input.spaceId.trim() : before.spaceId;
      const finalScope: NeuralFilterScope = scope === 'space' && rawSpace ? 'space' : 'global';
      const hosts = input.hosts === null ? undefined : input.hosts !== undefined ? normalizeHosts(input.hosts) : before.hosts;
      const threshold = input.threshold === null
        ? undefined
        : typeof input.threshold === 'number' && Number.isFinite(input.threshold)
          ? Math.min(0.95, Math.max(0.2, input.threshold))
          : before.threshold;
      const textChanged = topicHashOf(nextText) !== topicHashOf(before.text);
      const updated: NeuralFilterRule = {
        ...before,
        text: nextText,
        label: ruleLabelOf(nextText),
        scope: finalScope,
        ...(finalScope === 'space' && rawSpace ? {spaceId: rawSpace} : {}),
        enabled: input.enabled ?? before.enabled,
        ...(threshold !== undefined ? {threshold} : {}),
        ...(hosts ? {hosts} : {}),
        updatedAt: now(),
        ...(textChanged ? {} : before.embedding ? {embedding: before.embedding} : {}),
      };
      if (finalScope === 'global') delete updated.spaceId;
      if (threshold === undefined) delete updated.threshold;
      if (!hosts) delete updated.hosts;
      if (textChanged) delete updated.embedding;
      const rules = [...state.rules];
      rules[index] = updated;
      return {rule: updated, state: save(accountId, {...state, rules})};
    },
    removeRule(accountId, id) {
      const state = load(accountId);
      const rules = state.rules.filter(rule => rule.id !== id);
      if (rules.length === state.rules.length) return {removed: false, state};
      return {removed: true, state: save(accountId, {...state, rules})};
    },
    cacheEmbeddings(accountId, updates) {
      if (!updates.size) return load(accountId);
      const state = load(accountId);
      let changed = false;
      const rules = state.rules.map(rule => {
        const next = updates.get(rule.id);
        if (!next || next.textHash !== topicHashOf(rule.text)) return rule;
        if (rule.embedding?.vectorSq8 === next.vectorSq8 && rule.embedding.scale === next.scale && rule.embedding.textHash === next.textHash) {
          return rule;
        }
        changed = true;
        return {...rule, embedding: next};
      });
      return changed ? save(accountId, {...state, rules}) : state;
    },
  };
}
