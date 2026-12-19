// Hybrid lexical + local cosine-similarity scorer for On-Device Neural Web Filter ("Semantic Adblock").
// Strictly 0 network/API calls: every embedding comes solely from Aux's local CoreML `memory-helper`
// (`bekko-embedding-v1-a8m` via `embed_batch`). Ephemeral mode (Ghost tabs) bypasses the post LRU cache.
import {createHash} from 'node:crypto';
import type {LauncherEmbedding} from '../memory/manager.ts';
import {
  effectiveThreshold,
  isWithinOneEdit,
  normalizeRuleTopic,
  ruleAppliesTo,
  topicHashOf,
  type CachedRuleEmbedding,
  type NeuralFilterRule,
  type NeuralFilterStore,
} from './store.ts';

export interface ScoreCandidate {
  id: string;
  text: string;
}

export interface ScoreMatch {
  id: string;
  ruleId: string;
  ruleLabel: string;
  ruleText: string;
  score: number;
}

export interface ScoreBatchResult {
  available: boolean;
  matches: ScoreMatch[];
}

export type LocalEmbedBatch = (texts: string[]) => Promise<LauncherEmbedding[]>;

interface DecodedVector {
  bytes: Int8Array;
  scale: number;
}

interface RuleToken {
  raw: string;
  lower: string;
  upper: string;
  stem: string;
  isProper: boolean;
}

interface AnalyzedRule {
  topic: string;
  phraseWords: string[];
  tokens: RuleToken[];
  properTokens: RuleToken[];
  anchorText?: string;
  qualifierByToken: Map<string, string>;
}

interface PostTokenInfo {
  exactForms: Set<string>;
  midSentenceCapitalized: boolean;
}

interface AnalyzedPost {
  words: string[];
  byLower: Map<string, PostTokenInfo>;
  byStem: Set<string>;
}

/** `memory-helper` `embed_batch` accepts 1..32 texts, each <= 2048 UTF-8 bytes. */
const EMBED_BATCH_SIZE = 32;
const MAX_TEXT_UTF8_BYTES = 1500;
const POST_CACHE_MAX = 2048;
const MAX_POST_WINDOWS = 5;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'for', 'of', 'in', 'on', 'at', 'to', 'from', 'by', 'with',
  'about', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these', 'those',
  'my', 'your', 'our', 'their', 'it', 'its', 'all', 'any', 'more', 'no', 'not', 'into', 'over', 'under',
  'posts', 'post', 'tweets', 'tweet', 'skeets', 'skeet', 'videos', 'video', 'threads', 'thread',
  'comments', 'comment', 'replies', 'reply', 'articles', 'article', 'stories', 'story',
  'content', 'items', 'item', 'stuff', 'anything', 'everything', 'things', 'thing', 'news', 'updates',
]);

export function decodeSq8(vectorSq8: string): Int8Array {
  const buf = Buffer.from(vectorSq8, 'base64');
  return new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Cosine similarity of two L2-normalized sq8 vectors from `bekko-embedding-v1-a8m`. */
export function cosineSq8(a: DecodedVector, b: DecodedVector): number {
  const count = Math.min(a.bytes.length, b.bytes.length);
  if (count === 0 || a.scale === 0 || b.scale === 0) return 0;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += a.bytes[i]! * b.bytes[i]!;
  return a.scale * b.scale * sum;
}

/** Truncates UTF-8 text cleanly without splitting multi-byte code points. */
export function clampUtf8(raw: string, maxBytes = MAX_TEXT_UTF8_BYTES): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let end = Math.min(clean.length, maxBytes);
  while (end > 0 && Buffer.byteLength(clean.slice(0, end), 'utf8') > maxBytes) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(clean.slice(0, end), 'utf8') - maxBytes) / 2));
  }
  if (end > 0 && end < clean.length && /[\uD800-\uDBFF]/.test(clean[end - 1]!)) end--;
  return clean.slice(0, end).trim();
}

const textDigest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24);

function stemWord(lower: string): string {
  if (lower.length <= 3) return lower;
  for (const [suffix, replacement] of [
    ['ings', ''],
    ['ing', ''],
    ['ies', 'y'],
    ['ied', 'y'],
    ['ers', ''],
    ['es', ''],
    ['ed', ''],
    ['s', ''],
  ] as const) {
    if (lower.endsWith(suffix) && lower.length - suffix.length >= 3) {
      return `${lower.slice(0, -suffix.length)}${replacement}`;
    }
  }
  return lower;
}

const TOKEN_RE = /[#@]?[\p{L}\p{N}]+/gu;
const CAMEL_PART_RE = /\p{Lu}?\p{Ll}+|\p{Lu}+(?=\p{Lu}\p{Ll}|\p{N}|$)|\p{N}+/gu;
const STARTS_UPPER = /^\p{Lu}/u;
const SENTENCE_START_BEFORE = /(?:^|[.!?\n—:]\s*)$/;

function splitCamel(token: string): string[] {
  const parts = token.match(CAMEL_PART_RE);
  return parts && parts.length > 1 ? parts : [];
}

function isMidSentencePosition(text: string, index: number): boolean {
  if (index <= 0) return false;
  const before = text.slice(Math.max(0, index - 8), index);
  return !SENTENCE_START_BEFORE.test(before);
}

function analyzePost(text: string): AnalyzedPost {
  const cleaned = text.replace(/['’]s(?![\p{L}\p{N}])/gu, '');
  const words: string[] = [];
  const byLower = new Map<string, PostTokenInfo>();
  const byStem = new Set<string>();

  const record = (raw: string, midSentenceCap: boolean) => {
    const lower = raw.toLowerCase();
    let info = byLower.get(lower);
    if (!info) {
      info = {exactForms: new Set(), midSentenceCapitalized: false};
      byLower.set(lower, info);
    }
    info.exactForms.add(raw);
    if (midSentenceCap && STARTS_UPPER.test(raw)) info.midSentenceCapitalized = true;
    byStem.add(stemWord(lower));
  };

  for (const match of cleaned.matchAll(TOKEN_RE)) {
    const raw = match[0].replace(/^[#@]+/, '');
    if (!raw) continue;
    const midSentence = isMidSentencePosition(cleaned, match.index ?? 0);
    words.push(raw.toLowerCase());
    record(raw, midSentence);
    for (const part of splitCamel(raw)) {
      record(part, midSentence || STARTS_UPPER.test(part));
    }
  }

  return {words, byLower, byStem};
}

function analyzeRule(topic: string): AnalyzedRule {
  const cleaned = topic.replace(/['’]s(?![\p{L}\p{N}])/gu, '');
  const rawTokens: string[] = [];
  const phraseWords: string[] = [];

  for (const match of cleaned.matchAll(TOKEN_RE)) {
    const raw = match[0].replace(/^[#@]+/, '');
    if (!raw) continue;
    phraseWords.push(raw.toLowerCase());
    rawTokens.push(raw);
  }

  const dedupe = (list: readonly string[]): RuleToken[] => {
    const seen = new Set<string>();
    const out: RuleToken[] = [];
    for (const raw of list) {
      const lower = raw.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push({
        raw,
        lower,
        upper: raw.toUpperCase(),
        stem: stemWord(lower),
        isProper: STARTS_UPPER.test(raw),
      });
    }
    return out;
  };

  const content = dedupe(rawTokens.filter(tok => tok.length >= 2 && !STOP_WORDS.has(tok.toLowerCase())));
  const tokens = content.length ? content : dedupe(rawTokens.filter(tok => tok.length >= 2));
  const properTokens = tokens.filter(tok => tok.isProper);
  const anchorText = properTokens.length > 0 && properTokens.length < tokens.length
    ? properTokens.map(tok => tok.raw).join(' ')
    : properTokens.length === 0 && tokens.length >= 2
      ? tokens[0]!.raw
      : undefined;

  const qualifierByToken = new Map<string, string>();
  if (tokens.length >= 2 && tokens.length <= 4) {
    for (const tok of tokens) {
      const rest = tokens.filter(other => other.lower !== tok.lower).map(other => other.raw).join(' ');
      if (rest) qualifierByToken.set(tok.lower, rest);
    }
  }

  return {topic, phraseWords, tokens, properTokens, ...(anchorText ? {anchorText} : {}), qualifierByToken};
}

function hasExactPhrase(phraseWords: readonly string[], postWords: readonly string[]): boolean {
  const len = phraseWords.length;
  if (len === 0 || len > postWords.length) return false;
  for (let i = 0; i <= postWords.length - len; i++) {
    let all = true;
    for (let j = 0; j < len; j++) {
      if (postWords[i + j] !== phraseWords[j]) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

function matchRuleToken(token: RuleToken, post: AnalyzedPost): {matched: boolean; exactCase: boolean; midSentenceCap: boolean} {
  const direct = post.byLower.get(token.lower);
  if (direct) {
    const exactCase = token.isProper && (direct.exactForms.has(token.raw) || direct.exactForms.has(token.upper));
    return {matched: true, exactCase, midSentenceCap: direct.midSentenceCapitalized};
  }
  // Allow safe morphological stemming on non-proper words >= 4 chars (or inflected capitalized words like "Spoilers"),
  // never stemming singular proper nouns like "Dune" -> "dunes" or short <= 3-char tokens like "Aux".
  if (token.lower.length >= 4 && (!token.isProper || token.stem !== token.lower) && post.byStem.has(token.stem)) {
    return {matched: true, exactCase: false, midSentenceCap: false};
  }
  // Minor typo resilience on longer topic words (>= 6 chars, same initial letter, <= 1 Damerau-Levenshtein edit).
  if (token.lower.length >= 6) {
    const firstChar = token.lower[0];
    for (const postWord of post.byLower.keys()) {
      if (postWord[0] !== firstChar || Math.abs(postWord.length - token.lower.length) > 1) continue;
      if (isWithinOneEdit(token.lower, postWord)) {
        return {matched: true, exactCase: false, midSentenceCap: false};
      }
    }
  }
  return {matched: false, exactCase: false, midSentenceCap: false};
}

/** Splits longer posts into compact windows so `bekko-embedding-v1-a8m`'s 64-token graph never clips late mentions. */
export function postWindows(text: string): string[] {
  const clamped = clampUtf8(text);
  if (!clamped) return [];
  const out = [clamped];
  const seen = new Set(out);
  const push = (chunk: string) => {
    const clean = clampUtf8(chunk);
    if (clean.length < 12 || seen.has(clean) || out.length >= MAX_POST_WINDOWS) return;
    seen.add(clean);
    out.push(clean);
  };

  const sentences = clamped.split(/(?<=[.!?])\s+|\s+—\s+|\n+/).map(s => s.trim()).filter(s => s.length >= 12);
  if (sentences.length > 1) {
    for (const sentence of sentences) push(sentence);
  }
  const words = clamped.split(/\s+/);
  if (words.length > 40) {
    for (let start = 24; start < words.length && out.length < MAX_POST_WINDOWS; start += 28) {
      push(words.slice(start, start + 44).join(' '));
    }
  }
  return out;
}

/** Evaluates pure exact/full-coverage lexical match (used both in hybrid scoring and as cold-start fallback). */
function exactLexicalScore(rule: AnalyzedRule, post: AnalyzedPost): number {
  if (!rule.tokens.length) return 0;
  if (rule.tokens.length === 1) {
    return matchRuleToken(rule.tokens[0]!, post).matched ? 0.92 : 0;
  }
  if (hasExactPhrase(rule.phraseWords, post.words)) return 0.95;
  let allMatched = true;
  for (const tok of rule.tokens) {
    if (!matchRuleToken(tok, post).matched) {
      allMatched = false;
      break;
    }
  }
  return allMatched ? 0.88 : 0;
}

function maxCosine(ruleVec: DecodedVector, postVecs: readonly DecodedVector[]): number {
  let best = -1;
  for (const postVec of postVecs) {
    const score = cosineSq8(ruleVec, postVec);
    if (score > best) best = score;
  }
  return best === -1 ? 0 : best;
}

function combineHybridScore({
  rule,
  post,
  semMax,
  anchorCos,
  restCosFor,
}: {
  rule: AnalyzedRule;
  post: AnalyzedPost;
  semMax: number;
  anchorCos: number;
  restCosFor: (matched: readonly RuleToken[]) => number;
}): number {
  const exact = exactLexicalScore(rule, post);
  if (exact > 0) return Math.max(semMax, exact);
  if (rule.tokens.length <= 1) return semMax;

  const matched: RuleToken[] = [];
  const matchedProper: RuleToken[] = [];
  const matchedExactCase: RuleToken[] = [];
  const matchedMidSentenceCap: RuleToken[] = [];

  for (const tok of rule.tokens) {
    const hit = matchRuleToken(tok, post);
    if (!hit.matched) continue;
    matched.push(tok);
    if (tok.isProper) matchedProper.push(tok);
    if (hit.exactCase) matchedExactCase.push(tok);
    if (hit.midSentenceCap) matchedMidSentenceCap.push(tok);
  }

  // If the rule names a proper entity (e.g. "Aux" in "Aux web browser", "Dune" in "spoilers for Dune"),
  // and the post neither mentions it lexically nor relates to it semantically, damp generic descriptor overlap.
  if (rule.properTokens.length > 0 && matchedProper.length === 0 && anchorCos < 0.25) {
    return semMax * 0.55;
  }

  if (!matched.length) {
    // If a descriptive rule names one proper entity + qualifiers (e.g. "spoilers for Dune"),
    // require qualifier relevance when zero tokens matched lexically (avoids "sand dunes").
    if (rule.properTokens.length === 1 && rule.tokens.length >= 2 && restCosFor(rule.properTokens) < 0.16) {
      return semMax * 0.7;
    }
    return semMax;
  }

  // For all-lowercase multi-word rules (e.g. "aux web browser", "crypto spam"), if a post only matches
  // trailing modifier words while missing the lead subject both lexically and semantically, damp it.
  if (
    rule.properTokens.length === 0 &&
    !matched.some(tok => tok.lower === rule.tokens[0]!.lower) &&
    anchorCos < 0.22
  ) {
    return semMax * 0.6;
  }

  // Multi-word proper name (e.g. "Taylor Swift"): matching only one name without high semantic cosine shouldn't boost.
  if (rule.properTokens.length === rule.tokens.length && matched.length < rule.tokens.length) {
    return semMax;
  }

  const coverage = matched.length / rule.tokens.length;
  const restCos = restCosFor(matched);

  // Strong multi-token partial match (e.g. "Aux" + "browser" in "Aux web browser"), guarded when missing the lead subject.
  if (matched.length >= 2 && coverage >= 0.6) {
    const hasLead = matched.some(tok => tok.lower === rule.tokens[0]!.lower);
    if (hasLead || rule.properTokens.length > 0 || restCos >= 0.12) {
      return Math.max(semMax, Math.min(0.90, semMax + 0.30));
    }
  }

  // Single proper-noun anchor matched in a descriptive rule (e.g. "Aux" in "Aux web browser", "Dune" in "spoilers for Dune").
  if (matchedExactCase.length > 0 && rule.properTokens.length === 1) {
    if (semMax >= 0.34 || restCos >= 0.12) return Math.min(0.90, semMax + 0.18);
    if (restCos >= 0.02 && semMax >= 0.20) return Math.min(0.90, semMax + 0.15);
  }

  // All-lowercase rule whose matched entity appears as a mid-sentence proper noun in the post (e.g. "aux web browser" vs "building Aux").
  if (rule.properTokens.length === 0 && matchedMidSentenceCap.length > 0 && restCos >= 0.04 && semMax >= 0.22) {
    return Math.min(0.90, semMax + 0.15);
  }

  // Corroborated partial match (e.g. "crypto" in "crypto spam" alongside spam/airdrop context).
  if (restCos >= 0.14 && semMax >= 0.32) {
    return Math.min(0.90, semMax + 0.14);
  }

  return semMax;
}

async function embedChunked(embedBatch: LocalEmbedBatch, texts: readonly string[]): Promise<LauncherEmbedding[]> {
  if (!texts.length) return [];
  const results: LauncherEmbedding[] = [];
  for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
    const chunk = texts.slice(offset, offset + EMBED_BATCH_SIZE);
    const vectors = await embedBatch(chunk);
    if (!Array.isArray(vectors) || vectors.length !== chunk.length) {
      throw new Error('Local embedder returned an unexpected vector count.');
    }
    for (const vec of vectors) {
      if (typeof vec?.vectorSq8 !== 'string' || !vec.vectorSq8 || typeof vec.scale !== 'number' || !Number.isFinite(vec.scale)) {
        throw new Error('Local embedder returned an invalid vector.');
      }
      results.push({vectorSq8: vec.vectorSq8, scale: vec.scale});
    }
  }
  return results;
}

export function createNeuralFilterMatcher({
  store,
  embedderFor,
}: {
  store: NeuralFilterStore;
  embedderFor(accountId: number): LocalEmbedBatch;
}) {
  // Bounded in-memory LRU of post-window embeddings (never persisted to disk; bypassed for Ghost tabs).
  const postCache = new Map<string, DecodedVector>();
  const decodedRules = new Map<string, {key: string; vector: DecodedVector}>();
  const analyzedRules = new Map<string, {topic: string; analyzed: AnalyzedRule}>();
  // In-memory cache of auxiliary sub-rule embeddings (anchor & qualifier strings for multi-word rules).
  const auxRuleVectors = new Map<string, DecodedVector>();

  const rememberPost = (key: string, vector: DecodedVector) => {
    postCache.delete(key);
    postCache.set(key, vector);
    if (postCache.size > POST_CACHE_MAX) {
      const oldest = postCache.keys().next().value;
      if (oldest !== undefined) postCache.delete(oldest);
    }
  };

  const getAnalyzedRule = (rule: NeuralFilterRule): AnalyzedRule => {
    const topic = normalizeRuleTopic(rule.text);
    const hit = analyzedRules.get(rule.id);
    if (hit && hit.topic === topic) return hit.analyzed;
    const analyzed = analyzeRule(topic);
    analyzedRules.set(rule.id, {topic, analyzed});
    return analyzed;
  };

  const decodeRule = (rule: NeuralFilterRule): DecodedVector | undefined => {
    const emb = rule.embedding;
    if (!emb?.vectorSq8) return undefined;
    const key = `${emb.textHash}:${emb.scale}:${emb.vectorSq8}`;
    const hit = decodedRules.get(rule.id);
    if (hit && hit.key === key) return hit.vector;
    const vector: DecodedVector = {bytes: decodeSq8(emb.vectorSq8), scale: emb.scale};
    decodedRules.set(rule.id, {key, vector});
    return vector;
  };

  /** Computes and persists local embeddings for any rules lacking a fresh cached vector. */
  async function ensureRuleEmbeddings(accountId: number, rules: readonly NeuralFilterRule[]): Promise<NeuralFilterRule[]> {
    const stale = rules.filter(rule => !rule.embedding || rule.embedding.textHash !== topicHashOf(rule.text));
    if (!stale.length) return [...rules];
    const topics = stale.map(rule => clampUtf8(normalizeRuleTopic(rule.text)));
    const vectors = await embedChunked(embedderFor(accountId), topics);
    const updates = new Map<string, CachedRuleEmbedding>();
    for (let i = 0; i < stale.length; i++) {
      const rule = stale[i]!;
      const vec = vectors[i]!;
      updates.set(rule.id, {
        vectorSq8: vec.vectorSq8,
        scale: vec.scale,
        model: 'bekko-embedding-v1-a8m',
        textHash: topicHashOf(rule.text),
      });
    }
    const saved = store.cacheEmbeddings(accountId, updates);
    const byId = new Map(saved.rules.map(rule => [rule.id, rule]));
    return rules.map(rule => byId.get(rule.id) ?? rule);
  }

  /** Computes in-memory anchor & qualifier embeddings for multi-word rules once per rule topic. */
  async function ensureAuxRuleEmbeddings(accountId: number, rules: readonly AnalyzedRule[]): Promise<void> {
    const missing: string[] = [];
    const missingSet = new Set<string>();
    const enqueue = (text: string | undefined) => {
      if (!text) return;
      const key = clampUtf8(text);
      if (!key || auxRuleVectors.has(key) || missingSet.has(key)) return;
      missingSet.add(key);
      missing.push(key);
    };
    for (const analyzed of rules) {
      enqueue(analyzed.anchorText);
      for (const rest of analyzed.qualifierByToken.values()) enqueue(rest);
    }
    if (!missing.length) return;
    const vectors = await embedChunked(embedderFor(accountId), missing);
    for (let i = 0; i < missing.length; i++) {
      auxRuleVectors.set(missing[i]!, {bytes: decodeSq8(vectors[i]!.vectorSq8), scale: vectors[i]!.scale});
    }
  }

  function lexicalFallbackMatches(
    activeRules: readonly NeuralFilterRule[],
    sensitivity: 'relaxed' | 'balanced' | 'strict',
    items: readonly ScoreCandidate[],
  ): ScoreMatch[] {
    const specs = activeRules.map(rule => ({
      rule,
      analyzed: getAnalyzedRule(rule),
      cutoff: effectiveThreshold(rule, sensitivity),
    }));
    const matches: ScoreMatch[] = [];
    for (const item of items) {
      const clamped = clampUtf8(item.text);
      if (!clamped) continue;
      const post = analyzePost(clamped);
      let best: {rule: NeuralFilterRule; score: number} | undefined;
      for (const spec of specs) {
        const score = exactLexicalScore(spec.analyzed, post);
        if (score >= spec.cutoff && (!best || score > best.score)) {
          best = {rule: spec.rule, score};
        }
      }
      if (best) {
        matches.push({
          id: item.id,
          ruleId: best.rule.id,
          ruleLabel: best.rule.label,
          ruleText: best.rule.text,
          score: Number(best.score.toFixed(4)),
        });
      }
    }
    return matches;
  }

  return {
    /** Pre-warms a newly added or edited rule's local embedding (best effort when helper is preparing). */
    async primeRule(accountId: number, ruleId: string): Promise<boolean> {
      const rule = store.read(accountId).rules.find(entry => entry.id === ruleId);
      if (!rule) return false;
      try {
        await ensureRuleEmbeddings(accountId, [rule]);
        await ensureAuxRuleEmbeddings(accountId, [getAnalyzedRule(rule)]).catch(() => undefined);
        return true;
      } catch {
        return false;
      }
    },

    /** Scores a batch of visible page items against all active rules for `(spaceId, host)` locally. */
    async scoreBatch({
      accountId,
      spaceId,
      host,
      ephemeral = false,
      items,
    }: {
      accountId: number;
      spaceId?: string | undefined;
      host?: string | undefined;
      ephemeral?: boolean | undefined;
      items: readonly ScoreCandidate[];
    }): Promise<ScoreBatchResult> {
      const state = store.read(accountId);
      if (!state.enabled) return {available: true, matches: []};
      const active = state.rules.filter(rule => ruleAppliesTo(rule, spaceId, host));
      if (!active.length || !items.length) return {available: true, matches: []};

      let readyRules: NeuralFilterRule[];
      try {
        readyRules = await ensureRuleEmbeddings(accountId, active);
      } catch {
        return {available: false, matches: lexicalFallbackMatches(active, state.sensitivity, items)};
      }

      const ruleSpecs = readyRules
        .map(rule => {
          const vector = decodeRule(rule);
          return vector
            ? {rule, analyzed: getAnalyzedRule(rule), vector, cutoff: effectiveThreshold(rule, state.sensitivity)}
            : undefined;
        })
        .filter((entry): entry is {rule: NeuralFilterRule; analyzed: AnalyzedRule; vector: DecodedVector; cutoff: number} => entry !== undefined);
      if (!ruleSpecs.length) {
        return {available: false, matches: lexicalFallbackMatches(active, state.sensitivity, items)};
      }

      try {
        await ensureAuxRuleEmbeddings(accountId, ruleSpecs.map(spec => spec.analyzed));
      } catch {
        // Non-fatal: continue with main rule vectors if auxiliary embedding fails transiently.
      }

      const prepared = items.map(item => {
        const clamped = clampUtf8(item.text);
        const windows = clamped ? postWindows(clamped) : [];
        return {
          id: item.id,
          text: clamped,
          post: clamped ? analyzePost(clamped) : undefined,
          windows: windows.map(text => ({text, digest: textDigest(text)})),
        };
      });

      const resolved = new Map<string, DecodedVector>();
      const missing: {digest: string; text: string}[] = [];
      const missingKeys = new Set<string>();

      for (const item of prepared) {
        for (const win of item.windows) {
          if (!ephemeral) {
            const cached = postCache.get(win.digest);
            if (cached) {
              rememberPost(win.digest, cached);
              resolved.set(win.digest, cached);
              continue;
            }
          }
          if (!missingKeys.has(win.digest)) {
            missingKeys.add(win.digest);
            missing.push(win);
          }
        }
      }

      if (missing.length) {
        try {
          const vectors = await embedChunked(embedderFor(accountId), missing.map(entry => entry.text));
          for (let i = 0; i < missing.length; i++) {
            const decoded: DecodedVector = {bytes: decodeSq8(vectors[i]!.vectorSq8), scale: vectors[i]!.scale};
            resolved.set(missing[i]!.digest, decoded);
            if (!ephemeral) rememberPost(missing[i]!.digest, decoded);
          }
        } catch {
          return {available: false, matches: lexicalFallbackMatches(active, state.sensitivity, items)};
        }
      }

      const matches: ScoreMatch[] = [];
      for (const item of prepared) {
        if (!item.post || !item.windows.length) continue;
        const postVecs = item.windows
          .map(win => resolved.get(win.digest))
          .filter((vec): vec is DecodedVector => vec !== undefined);
        if (!postVecs.length) continue;

        let best: {rule: NeuralFilterRule; score: number} | undefined;
        for (const spec of ruleSpecs) {
          const semMax = maxCosine(spec.vector, postVecs);
          const anchorVec = spec.analyzed.anchorText ? auxRuleVectors.get(clampUtf8(spec.analyzed.anchorText)) : undefined;
          const anchorCos = anchorVec ? maxCosine(anchorVec, postVecs) : 1;
          const score = combineHybridScore({
            rule: spec.analyzed,
            post: item.post,
            semMax,
            anchorCos,
            restCosFor: matched => {
              if (matched.length === 1) {
                const restText = spec.analyzed.qualifierByToken.get(matched[0]!.lower);
                const restVec = restText ? auxRuleVectors.get(clampUtf8(restText)) : undefined;
                return restVec ? maxCosine(restVec, postVecs) : 0;
              }
              return 0;
            },
          });
          if (score >= spec.cutoff && (!best || score > best.score)) {
            best = {rule: spec.rule, score};
          }
        }
        if (best) {
          matches.push({
            id: item.id,
            ruleId: best.rule.id,
            ruleLabel: best.rule.label,
            ruleText: best.rule.text,
            score: Number(best.score.toFixed(4)),
          });
        }
      }
      return {available: true, matches};
    },
  };
}
