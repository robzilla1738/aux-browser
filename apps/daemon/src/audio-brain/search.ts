// Hybrid local semantic jump-to-timestamp engine for Silent Audio Brain.
// Combines SQLite FTS5 lexical matching + on-device CoreML embeddings (`bekko-embedding-v1-a8m` via memory-helper)
// over 3-segment context windows so natural-language queries ("where they explain WAL locking") land on the exact second.
import {createHash} from 'node:crypto';
import type {LauncherEmbedding} from '../memory/manager.ts';
import {clampUtf8, cosineSq8, decodeSq8} from '../neural-filter/matcher.ts';
import type {AudioBrainStore} from './store.ts';
import type {AudioBrainJumpMatch, AudioBrainSegmentEmbedding} from './types.ts';

export type LocalEmbedder = (texts: string[]) => Promise<LauncherEmbedding[]>;

const EMBED_BATCH_SIZE = 32;
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'about', 'where', 'when', 'what',
  'who', 'how', 'why', 'they', 'them', 'their', 'he', 'she', 'we', 'you', 'it', 'that',
  'this', 'these', 'those', 'did', 'do', 'does', 'say', 'said', 'talk', 'talked', 'talking',
  'explain', 'explained', 'explaining', 'mention', 'mentioned', 'jump', 'go', 'part', 'moment',
]);

function contentTokens(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length >= 2 && !STOP_WORDS.has(token));
}

function windowHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 20);
}

/** Scores lexical relevance (exact phrase + token overlap + prefix hits) between query and segment text. */
export function lexicalScore(query: string, segmentText: string, windowText: string): number {
  const cleanQuery = query.trim().toLowerCase();
  if (!cleanQuery) return 0;
  const segLower = segmentText.toLowerCase();
  const winLower = windowText.toLowerCase();

  let score = 0;
  if (segLower.includes(cleanQuery)) score += 1.0;
  else if (winLower.includes(cleanQuery)) score += 0.65;

  const qTokens = contentTokens(query);
  if (!qTokens.length) return score;

  const segTokens = new Set(contentTokens(segmentText));
  const winTokens = new Set(contentTokens(windowText));
  let segHits = 0;
  let winHits = 0;
  for (const qt of qTokens) {
    if (segTokens.has(qt) || segLower.includes(qt)) {
      segHits += 1;
      winHits += 1;
    } else if (winTokens.has(qt) || winLower.includes(qt)) {
      winHits += 0.7;
    } else if (qt.length >= 4 && [...segTokens].some(st => st.startsWith(qt.slice(0, 4)) || qt.startsWith(st.slice(0, 4)))) {
      segHits += 0.5;
      winHits += 0.5;
    }
  }
  score += (segHits / qTokens.length) * 0.9 + (winHits / qTokens.length) * 0.45;
  return score;
}

async function embedAll(embedder: LocalEmbedder, texts: readonly string[]): Promise<LauncherEmbedding[]> {
  const out: LauncherEmbedding[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const vectors = await embedder(batch);
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error('Unexpected local embedder vector count.');
    }
    out.push(...vectors);
  }
  return out;
}

export interface SemanticJumpOptions {
  accountId: number;
  sessionId: string;
  query: string;
  limit?: number;
  store: AudioBrainStore;
  embedder?: LocalEmbedder | null;
}

/** Finds the best matching timestamps in a recording using hybrid lexical + CoreML semantic similarity. */
export async function semanticJumpSearch(options: SemanticJumpOptions): Promise<{
  matches: AudioBrainJumpMatch[];
  usedSemantic: boolean;
}> {
  const query = options.query.trim();
  const limit = Math.min(Math.max(1, options.limit ?? 5), 20);
  if (!query) return {matches: [], usedSemantic: false};

  const detail = options.store.getSessionDetail(options.accountId, options.sessionId);
  if (!detail || !detail.segments.length) return {matches: [], usedSemantic: false};

  const segRows = options.store.getSegmentRowsWithEmbeddings(options.accountId, options.sessionId);
  const bookmarkedIds = new Set(detail.bookmarks.map(b => b.segmentId).filter(Boolean));

  // Embed each segment's own text directly (expanding very short utterances with brief neighbor context),
  // so semantic jump lands on the exact segment that explains the topic rather than its predecessor.
  const windows = segRows.map((seg, idx) => {
    const prev = idx > 0 ? segRows[idx - 1]!.text : '';
    const next = idx + 1 < segRows.length ? segRows[idx + 1]!.text : '';
    const combined = clampUtf8([prev, seg.text, next].filter(Boolean).join(' '));
    const embedText = clampUtf8(seg.text.length >= 36 ? seg.text : [prev, seg.text, next].filter(Boolean).join(' '));
    return {seg, prev, next, combined, embedText, hash: windowHash(embedText)};
  });

  // 1. Lexical pass (always runs, <2ms even for multi-hour meetings).
  const lexScores = windows.map(w => lexicalScore(query, w.seg.text, w.combined));

  // 2. On-device CoreML semantic embedding pass (best-effort; caches sq8 vectors in SQLite).
  let semanticScores: number[] | null = null;
  let usedSemantic = false;
  if (options.embedder) {
    try {
      const missingIndices: number[] = [];
      const missingTexts: string[] = [];
      for (let i = 0; i < windows.length; i++) {
        const row = windows[i]!.seg;
        if (!row.embeddingSq8 || row.embeddingScale === null || row.embeddingHash !== windows[i]!.hash) {
          missingIndices.push(i);
          missingTexts.push(windows[i]!.embedText);
        }
      }

      const [queryVecArr, newSegVecs] = await Promise.all([
        embedAll(options.embedder, [clampUtf8(query)]),
        missingTexts.length ? embedAll(options.embedder, missingTexts) : Promise.resolve([]),
      ]);

      const queryVec = queryVecArr[0];
      if (queryVec?.vectorSq8 && Number.isFinite(queryVec.scale)) {
        const decodedQuery = {bytes: decodeSq8(queryVec.vectorSq8), scale: queryVec.scale};
        const toSave: AudioBrainSegmentEmbedding[] = [];
        const freshMap = new Map<number, LauncherEmbedding>();
        for (let j = 0; j < missingIndices.length; j++) {
          const idx = missingIndices[j]!;
          const vec = newSegVecs[j]!;
          freshMap.set(idx, vec);
          toSave.push({
            segmentId: windows[idx]!.seg.id,
            vectorSq8: vec.vectorSq8,
            scale: vec.scale,
            textHash: windows[idx]!.hash,
          });
        }
        if (toSave.length) {
          options.store.saveSegmentEmbeddings(options.accountId, toSave);
        }

        semanticScores = windows.map((w, idx) => {
          const fresh = freshMap.get(idx);
          const sq8 = fresh?.vectorSq8 ?? w.seg.embeddingSq8;
          const scale = fresh?.scale ?? w.seg.embeddingScale;
          if (!sq8 || scale === null) return 0;
          return Math.max(0, cosineSq8(decodedQuery, {bytes: decodeSq8(sq8), scale}));
        });
        usedSemantic = true;
      }
    } catch {
      // Fall back cleanly to lexical matching when helper is preparing/unavailable.
      semanticScores = null;
      usedSemantic = false;
    }
  }

  // 3. Fuse lexical + semantic + bookmark signal cleanly.
  const scored = windows.map((w, idx) => {
    const lex = lexScores[idx] ?? 0;
    const sem = semanticScores ? (semanticScores[idx] ?? 0) : 0;
    const bookmarkBoost = bookmarkedIds.has(w.seg.id) ? 0.08 : 0;
    const combinedScore = usedSemantic
      ? sem * 0.62 + Math.min(lex, 2.0) * 0.45 + bookmarkBoost
      : lex + bookmarkBoost;
    const matchKind: AudioBrainJumpMatch['matchKind'] =
      lex >= 0.45 && sem >= 0.28 ? 'hybrid'
      : lex >= 0.35 ? 'exact'
      : 'semantic';
    return {w, lex, sem, score: combinedScore, matchKind};
  });

  // Require a meaningful signal (either lexical hit or semantic floor >= 0.20).
  const qualified = scored
    .filter(item => item.lex > 0.15 || (usedSemantic && item.sem >= 0.20))
    .sort((a, b) => b.score - a.score || a.w.seg.seq - b.w.seg.seq);

  // Deduplicate adjacent segments within 2 sequences so results span distinct moments.
  const picked: AudioBrainJumpMatch[] = [];
  for (const item of qualified) {
    if (picked.some(existing => Math.abs(existing.seq - item.w.seg.seq) <= 1)) continue;
    picked.push({
      sessionId: options.sessionId,
      segmentId: item.w.seg.id,
      seq: item.w.seg.seq,
      source: item.w.seg.source,
      speaker: item.w.seg.speaker,
      elapsedMs: item.w.seg.elapsedMs,
      mediaTimeSec: item.w.seg.mediaTimeSec,
      excerpt: item.w.seg.text,
      contextBefore: item.w.prev,
      contextAfter: item.w.next,
      score: Number(item.score.toFixed(4)),
      matchKind: item.matchKind,
    });
    if (picked.length >= limit) break;
  }

  return {matches: picked, usedSemantic};
}
