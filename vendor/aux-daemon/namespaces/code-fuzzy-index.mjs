/* See THIRD_PARTY.md for applicable source credits. */
import {lstatSync} from 'node:fs';
import path from 'node:path';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_IDLE_MS = 15 * 60_000;
const UNWATCHED_TTL_MS = 5_000;
const LSP_TIMEOUT_MS = 1_500;
const SWEEP_INTERVAL_MS = 60_000;

/** 32-bit ASCII character presence bitmask for O(1) rejection of non-matching paths. */
function charMask(lower) {
  let mask = 0;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    if (code >= 97 && code <= 122) mask |= 1 << (code - 97);
    else if (code >= 48 && code <= 57) mask |= 1 << (26 + (code - 48) % 6);
  }
  return mask;
}

function buildEntry(filePath) {
  const lower = filePath.toLowerCase();
  const baseStart = filePath.lastIndexOf('/') + 1;
  return {
    path: filePath,
    lower,
    baseStart,
    baseLower: lower.slice(baseStart),
    mask: charMask(lower),
  };
}

function isBoundary(text, index) {
  if (index === 0) return true;
  const prev = text.charCodeAt(index - 1);
  if (prev === 47 || prev === 45 || prev === 95 || prev === 46 || prev === 32) return true; // / - _ . space
  const cur = text.charCodeAt(index);
  return prev >= 97 && prev <= 122 && cur >= 65 && cur <= 90; // camelCase boundary
}

/** Parses Quick Open queries supporting `:line`, `:line:column`, `@symbol`, and `file@symbol`. */
export function parseSearchQuery(rawQuery) {
  const trimmed = String(rawQuery ?? '').trim();
  if (!trimmed) return {mode: 'file', fileQuery: '', symbolQuery: '', line: undefined, column: undefined};

  if (trimmed.startsWith('@')) {
    return {mode: 'symbol', fileQuery: '', symbolQuery: trimmed.slice(1).trim(), line: undefined, column: undefined};
  }

  let body = trimmed;
  let line;
  let column;
  const lineMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (lineMatch) {
    const parsedLine = Number(lineMatch[2]);
    const parsedCol = lineMatch[3] !== undefined ? Number(lineMatch[3]) : undefined;
    if (Number.isSafeInteger(parsedLine) && parsedLine >= 1) {
      body = lineMatch[1].trim();
      line = parsedLine;
      if (parsedCol !== undefined && Number.isSafeInteger(parsedCol) && parsedCol >= 1) column = parsedCol;
    }
  }

  const atIdx = body.lastIndexOf('@');
  if (atIdx > 0) {
    return {
      mode: 'file-symbol',
      fileQuery: body.slice(0, atIdx).trim(),
      symbolQuery: body.slice(atIdx + 1).trim(),
      line,
      column,
    };
  }
  return {mode: 'file', fileQuery: body, symbolQuery: '', line, column};
}

function collapseRanges(positions) {
  if (!positions.length) return [];
  const ranges = [];
  let start = positions[0];
  let end = start + 1;
  for (let i = 1; i < positions.length; i++) {
    const pos = positions[i];
    if (pos === end) end = pos + 1;
    else {
      ranges.push([start, end]);
      start = pos;
      end = pos + 1;
    }
  }
  ranges.push([start, end]);
  return ranges;
}

/** Subsequence fuzzy match scorer with boundary, basename, and contiguous-run bonuses.
 * Returns `{score, ranges}` or `null` if `queryLower` is not a subsequence of `entry.lower`. */
export function scoreFuzzyEntry(entry, queryLower, queryMask) {
  if ((entry.mask & queryMask) !== queryMask) return null;
  const qLen = queryLower.length;
  const pLen = entry.lower.length;
  if (qLen > pLen) return null;

  const {path: orig, lower, baseStart, baseLower} = entry;

  // Fast check: try matching strictly within the basename first if possible, otherwise across the full path.
  const matchFrom = startAt => {
    const positions = new Array(qLen);
    let p = startAt;
    for (let q = 0; q < qLen; q++) {
      const ch = queryLower.charCodeAt(q);
      let found = -1;
      let fallback = -1;
      for (let k = p; k < pLen; k++) {
        if (lower.charCodeAt(k) !== ch) continue;
        if (fallback < 0) fallback = k;
        // Prefer consecutive continuation or word boundary within the same path.
        if (q > 0 && k === positions[q - 1] + 1) { found = k; break; }
        if (isBoundary(orig, k)) { found = k; break; }
      }
      const chosen = found >= 0 ? found : fallback;
      if (chosen < 0) return null;
      positions[q] = chosen;
      p = chosen + 1;
    }
    return positions;
  };

  // Exact earliest-subsequence fallback so greedy boundary jumping never causes false negatives
  // (e.g. 'zaxb/c/a.ts' queried with 'axb' must match contiguous 'axb' at index 1..4).
  const matchEarliest = startAt => {
    const sub = lower.indexOf(queryLower, startAt);
    if (sub >= 0) {
      const positions = new Array(qLen);
      for (let q = 0; q < qLen; q++) positions[q] = sub + q;
      return positions;
    }
    const positions = new Array(qLen);
    let p = startAt;
    for (let q = 0; q < qLen; q++) {
      const idx = lower.indexOf(queryLower[q], p);
      if (idx < 0) return null;
      positions[q] = idx;
      p = idx + 1;
    }
    return positions;
  };

  let positions = matchFrom(baseStart);
  if (!positions) positions = matchFrom(0);
  if (!positions) positions = matchEarliest(0);
  if (!positions) return null;

  let score = 0;
  if (baseLower === queryLower) score += 500;
  else if (baseLower.startsWith(queryLower)) score += 300;
  else {
    const baseSub = baseLower.indexOf(queryLower);
    if (baseSub >= 0) score += 180 - Math.min(baseSub, 40);
    else {
      const pathSub = lower.indexOf(queryLower);
      if (pathSub >= 0) score += 90 - Math.min(pathSub, 40);
    }
  }

  let run = 0;
  for (let i = 0; i < qLen; i++) {
    const pos = positions[i];
    const inBase = pos >= baseStart;
    if (inBase) score += 12;
    if (isBoundary(orig, pos)) score += inBase ? 42 : 24;
    if (i > 0) {
      const gap = pos - positions[i - 1] - 1;
      if (gap === 0) {
        run += 1;
        score += 18 + Math.min(run * 4, 24);
      } else {
        run = 0;
        score -= Math.min(gap * 1.2, 20);
      }
    }
  }

  score -= pLen * 0.25;
  return {score: Math.round(score * 100) / 100, ranges: collapseRanges(positions)};
}

/** Standalone convenience scorer for tests and ad-hoc lists. */
export function scoreFuzzyPath(filePath, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return {score: 0, ranges: []};
  return scoreFuzzyEntry(buildEntry(filePath), q, charMask(q));
}

function insertSorted(sortedArray, value) {
  let lo = 0, hi = sortedArray.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedArray[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  sortedArray.splice(lo, 0, value);
  return lo;
}

/** The symbols matching `query` and, when the service says, the language servers that answered for `root`
 * (`{running, unavailable}`). `lspSymbols` answers with the symbols, or `{symbols, languageServers}`. */
async function queryLspWithTimeout(lspSymbols, root, query, limit) {
  const fn = lspSymbols ?? (typeof globalThis.__auxLsp?.workspaceSymbols === 'function'
    ? (r, q, l) => globalThis.__auxLsp.workspaceSymbols(r, q, l)
    : null);
  if (!fn) return {symbols: []};
  let timer;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => fn(root, query, limit)),
      new Promise(resolve => {
        timer = setTimeout(() => resolve([]), LSP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    const result = Array.isArray(answer) ? answer : answer?.symbols;
    const languageServers = Array.isArray(answer) ? undefined : answer?.languageServers;
    if (!Array.isArray(result)) return {symbols: [], ...(languageServers ? {languageServers} : {})};
    const symbols = result.slice(0, limit).flatMap(item => {
      if (!item || typeof item.name !== 'string') return [];
      const relPath = typeof item.relativePath === 'string' && item.relativePath
        ? item.relativePath
        : typeof item.path === 'string' && item.path
          ? (path.isAbsolute(item.path) ? path.relative(root, item.path).replaceAll(path.sep, '/') : item.path)
          : '';
      if (!relPath || relPath.startsWith('..')) return [];
      return [{
        name: item.name,
        kind: typeof item.kind === 'string' ? item.kind : 'symbol',
        path: relPath,
        line: Number.isSafeInteger(item.line) && item.line >= 1 ? item.line : 1,
        ...(Number.isSafeInteger(item.character) && item.character >= 0 ? {character: item.character} : {}),
        ...(typeof item.containerName === 'string' && item.containerName ? {containerName: item.containerName} : {}),
      }];
    });
    return {symbols, ...(languageServers ? {languageServers} : {})};
  } catch {
    return {symbols: []};
  } finally {
    clearTimeout(timer);
  }
}

/** Creates the daemon-side watched repository file + symbol search index. */
export function createFuzzyFileIndex({listFiles, checkIgnored, onChanged, isWatching = () => false, idleMs = DEFAULT_IDLE_MS, lspSymbols = null}) {
  const indexes = new Map();
  let sweepTimer = null;

  const sweepIdle = (now = Date.now()) => {
    if (!idleMs) return 0;
    const cutoff = now - idleMs;
    let evicted = 0;
    for (const [root, state] of [...indexes]) {
      if (!state.loading && state.lastUsedAt < cutoff) {
        indexes.delete(root);
        evicted += 1;
      }
    }
    if (!indexes.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    return evicted;
  };

  const ensureSweep = () => {
    if (sweepTimer || !idleMs) return;
    sweepTimer = setInterval(() => { sweepIdle(); }, Math.min(SWEEP_INTERVAL_MS, Math.max(1_000, Math.floor(idleMs / 3))));
    sweepTimer.unref?.();
  };

  async function applyIncrementalRenames(root, state, renamePaths) {
    const addedCandidates = [];
    let needsFullRescan = false;

    for (const rawRel of renamePaths) {
      const rel = String(rawRel).replaceAll('\\', '/').replace(/^\.\//, '');
      if (!rel || rel.startsWith('.git/') || rel === '.git') continue;
      let st = null;
      try { st = lstatSync(path.join(root, rel)); } catch {}
      if (!st) {
        if (state.pathSet.delete(rel)) {
          const idx = state.files.indexOf(rel);
          if (idx >= 0) {
            state.files.splice(idx, 1);
            state.entries.splice(idx, 1);
          }
          state.recentPaths.delete(rel);
        } else {
          // Might be a removed directory: drop any children under `${rel}/`.
          const prefix = `${rel}/`;
          let removedAny = false;
          for (let i = state.files.length - 1; i >= 0; i--) {
            if (state.files[i].startsWith(prefix)) {
              state.pathSet.delete(state.files[i]);
              state.recentPaths.delete(state.files[i]);
              state.files.splice(i, 1);
              state.entries.splice(i, 1);
              removedAny = true;
            }
          }
          if (!removedAny) continue;
        }
      } else if (st.isDirectory()) {
        needsFullRescan = true;
      } else if (st.isFile() || st.isSymbolicLink()) {
        if (state.pathSet.has(rel)) state.recentPaths.set(rel, Date.now());
        else addedCandidates.push(rel);
      }
    }

    if (needsFullRescan) {
      state.dirty = true;
      return;
    }
    if (!addedCandidates.length) return;

    const ignored = checkIgnored ? await checkIgnored(root, addedCandidates).catch(() => null) : null;
    if (ignored === null) {
      state.dirty = true;
      return;
    }
    const now = Date.now();
    for (const rel of addedCandidates) {
      if (ignored.has(rel) || state.pathSet.has(rel)) continue;
      state.pathSet.add(rel);
      const pos = insertSorted(state.files, rel);
      state.entries.splice(pos, 0, buildEntry(rel));
      state.recentPaths.set(rel, now);
    }
  }

  onChanged?.((root, details) => {
    const state = indexes.get(root);
    if (!state) return;
    if (!details) {
      state.dirty = true;
      return;
    }
    const {files = true, fullRescan = false, renamePaths = [], changedPaths = []} = details;
    if (fullRescan || (files && !renamePaths.length && !changedPaths.length)) {
      state.dirty = true;
      return;
    }
    const now = Date.now();
    for (const rel of changedPaths) {
      if (state.pathSet.has(rel)) state.recentPaths.set(rel, now);
    }
    if (renamePaths.length) {
      state.updating = (state.updating ?? Promise.resolve())
        .then(() => applyIncrementalRenames(root, state, renamePaths))
        .catch(() => { state.dirty = true; });
    }
  });

  async function ensureIndex(root) {
    let state = indexes.get(root);
    const now = Date.now();
    const unwatchedExpired = state && !isWatching(root) && now - state.loadedAt >= UNWATCHED_TTL_MS;
    if (state && !state.dirty && !unwatchedExpired) {
      if (state.updating) await state.updating;
      if (!state.dirty) {
        state.lastUsedAt = now;
        return state;
      }
    }
    if (state?.loading) {
      await state.loading;
      const fresh = indexes.get(root);
      if (fresh) fresh.lastUsedAt = Date.now();
      return fresh;
    }

    const previousRecent = state?.recentPaths ?? new Map();
    const placeholder = state ?? {
      files: [],
      entries: [],
      pathSet: new Set(),
      truncated: false,
      loadedAt: 0,
      lastUsedAt: now,
      dirty: true,
      loading: null,
      updating: null,
      recentPaths: previousRecent,
    };
    indexes.set(root, placeholder);
    ensureSweep();

    const load = (async () => {
      const listed = await listFiles(root);
      const files = listed.files;
      const entries = new Array(files.length);
      const pathSet = new Set();
      for (let i = 0; i < files.length; i++) {
        const filePath = files[i];
        pathSet.add(filePath);
        entries[i] = buildEntry(filePath);
      }
      placeholder.files = files;
      placeholder.entries = entries;
      placeholder.pathSet = pathSet;
      placeholder.truncated = !!listed.truncated;
      placeholder.loadedAt = Date.now();
      placeholder.lastUsedAt = placeholder.loadedAt;
      placeholder.dirty = false;
      return placeholder;
    })();
    placeholder.loading = load;
    try {
      return await load;
    } catch (error) {
      if (indexes.get(root) === placeholder && !placeholder.loadedAt) indexes.delete(root);
      throw error;
    } finally {
      placeholder.loading = null;
    }
  }

  async function filesOf(root) {
    const state = await ensureIndex(root);
    return {files: state.files, truncated: state.truncated};
  }

  async function searchFiles(root, {query = '', limit = DEFAULT_LIMIT} = {}) {
    const cappedLimit = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const parsed = parseSearchQuery(query);
    const needFiles = parsed.mode !== 'symbol';
    const needSymbols = parsed.mode === 'symbol' || parsed.mode === 'file-symbol';

    const [state, lsp] = await Promise.all([
      needFiles ? ensureIndex(root) : Promise.resolve(indexes.get(root) ?? {entries: [], truncated: false, recentPaths: new Map()}),
      needSymbols ? queryLspWithTimeout(lspSymbols, root, parsed.symbolQuery, cappedLimit) : Promise.resolve(null),
    ]);

    let fileHits = [];
    let total = 0;

    if (needFiles) {
      const qLower = parsed.fileQuery.toLowerCase();
      if (!qLower) {
        total = state.entries.length;
        // Boost recently modified files when query is empty, preserving sorted order for the rest.
        const recent = [...state.recentPaths.entries()]
          .filter(([rel]) => state.pathSet.has(rel))
          .sort((a, b) => b[1] - a[1])
          .map(([rel]) => rel);
        const picked = new Set();
        for (const rel of recent) {
          if (fileHits.length >= cappedLimit) break;
          picked.add(rel);
          fileHits.push({path: rel, score: 100, ranges: []});
        }
        for (let i = 0; i < state.entries.length && fileHits.length < cappedLimit; i++) {
          const filePath = state.entries[i].path;
          if (!picked.has(filePath)) fileHits.push({path: filePath, score: 0, ranges: []});
        }
      } else {
        const qMask = charMask(qLower);
        const top = [];
        let minTopScore = -Infinity;
        for (let i = 0; i < state.entries.length; i++) {
          const entry = state.entries[i];
          const scored = scoreFuzzyEntry(entry, qLower, qMask);
          if (!scored) continue;
          total += 1;
          const recencyBonus = state.recentPaths.has(entry.path) ? 15 : 0;
          const finalScore = scored.score + recencyBonus;
          if (top.length < cappedLimit || finalScore > minTopScore) {
            const hit = {path: entry.path, score: finalScore, ranges: scored.ranges};
            // Insertion sort into tiny bounded top-K array (K <= 200).
            let pos = top.length;
            while (pos > 0 && (hit.score > top[pos - 1].score || (hit.score === top[pos - 1].score && hit.path < top[pos - 1].path))) {
              pos--;
            }
            top.splice(pos, 0, hit);
            if (top.length > cappedLimit) top.pop();
            minTopScore = top[top.length - 1].score;
          }
        }
        fileHits = top;
      }
    }

    let symbols;
    if (needSymbols) {
      let filtered = lsp?.symbols ?? [];
      if (parsed.mode === 'file-symbol' && parsed.fileQuery) {
        const fq = parsed.fileQuery.toLowerCase();
        const fMask = charMask(fq);
        filtered = filtered.filter(sym => scoreFuzzyEntry(buildEntry(sym.path), fq, fMask) !== null);
      }
      symbols = filtered.slice(0, cappedLimit);
    }

    return {
      files: fileHits,
      ...(symbols !== undefined ? {symbols} : {}),
      ...(lsp?.languageServers ? {languageServers: lsp.languageServers} : {}),
      ...(parsed.line !== undefined ? {line: parsed.line} : {}),
      ...(parsed.column !== undefined ? {column: parsed.column} : {}),
      total,
      truncated: !!state.truncated,
    };
  }

  function evict(root) {
    indexes.delete(root);
  }

  function stop() {
    clearInterval(sweepTimer);
    sweepTimer = null;
    indexes.clear();
  }

  return {filesOf, searchFiles, evict, sweepIdle, stop, size: () => indexes.size};
}
