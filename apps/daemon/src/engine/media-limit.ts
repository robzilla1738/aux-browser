// Route-learned adaptive media-limit trimming with 25% cache headroom.
// When a provider rejects a request with 413 / too-many-images / media-limit, we learn the
// effective cap for that (provider, baseUrl, modelId) route and trim only the OLDEST images
// while preserving recent screenshots and ALL conversation text (never forcing text compaction).

const MEDIA_LIMIT_PATTERN = /\b413\b|too many images|maximum (?:number of )?images|max(?:imum)?\s+\d+\s+images|image limit|too much media|media limit|request entity too large|payload too large|request_too_large|body too large|total image size|image(?:s)? exceed(?:s)?|exceeds? (?:the )?(?:maximum )?(?:image|media|payload) (?:count|limit|size)/i;

export interface MediaLimit {
  maxImages?: number;
  maxBytes?: number;
  updatedAt: number;
}

export interface MediaUsage {
  images: number;
  imageBytes: number;
}

/** True when a provider error indicates a media count or HTTP 413 payload-size limit. */
export function isMediaLimitError(errorMessage: string | undefined): boolean {
  return !!errorMessage && MEDIA_LIMIT_PATTERN.test(errorMessage);
}

/** Count images and estimate decoded bytes across conversation rows. */
export function countMediaInRows(rows: readonly {content?: unknown}[]): MediaUsage {
  let images = 0;
  let imageBytes = 0;
  for (const row of rows) {
    if (!Array.isArray(row.content)) continue;
    for (const part of row.content) {
      if (part && typeof part === 'object' && (part as {type?: string}).type === 'image') {
        images += 1;
        const data = (part as {data?: unknown}).data;
        if (typeof data === 'string') imageBytes += Math.ceil(data.length * 0.75);
      }
    }
  }
  return {images, imageBytes};
}

export function createMediaLimitTracker() {
  const learned = new Map<string, MediaLimit>();

  return {
    get(routeKey: string): MediaLimit | undefined {
      return learned.get(routeKey);
    },

    /** Record a 413/media-limit rejection on `routeKey`, applying 25% cache-preserving headroom. */
    recordLimitHit(routeKey: string, observed: MediaUsage, now = Date.now()): MediaLimit {
      const prior = learned.get(routeKey);
      let nextImages: number | undefined;
      if (observed.images > 1) {
        // Leave 25% headroom so subsequent turns stay stable for prompt caching, while guaranteeing strict reduction.
        const headroomCap = Math.min(observed.images - 1, Math.max(1, Math.floor(observed.images * 0.75)));
        nextImages = prior?.maxImages !== undefined ? Math.min(prior.maxImages - 1, headroomCap) : headroomCap;
        nextImages = Math.max(0, nextImages);
      } else if (observed.images === 1) {
        // Even a single oversized image failed: drop it on retry so text conversation proceeds.
        nextImages = 0;
      }
      let nextBytes: number | undefined;
      if (observed.imageBytes > 0) {
        const byteCap = Math.floor(observed.imageBytes * 0.75);
        nextBytes = prior?.maxBytes !== undefined ? Math.min(Math.floor(prior.maxBytes * 0.75), byteCap) : byteCap;
      }
      const next: MediaLimit = {
        ...nextImages !== undefined ? {maxImages: nextImages} : {},
        ...nextBytes !== undefined ? {maxBytes: nextBytes} : {},
        updatedAt: now,
      };
      learned.set(routeKey, next);
      return next;
    },

    clear(routeKey?: string): void {
      if (routeKey) learned.delete(routeKey);
      else learned.clear();
    },
  };
}

export const routeMediaLimits = createMediaLimitTracker();

export const DEFAULT_MEDIA_TRIM_PLACEHOLDER = '[Older image omitted to fit provider media limit; text history preserved.]';

/** Replace only the OLDEST images exceeding `limit` with compact text placeholders.
 * Returns the input array unchanged when already within limit (zero cache churn). */
export function trimOlderMedia<T extends {role: string; content?: unknown}>(
  rows: readonly T[],
  limit: {maxImages?: number; maxBytes?: number} | undefined,
  placeholder?: (part: {mimeType?: string}) => string,
): {rows: T[]; trimmed: number} {
  if (!limit || (limit.maxImages === undefined && limit.maxBytes === undefined)) {
    return {rows: rows as T[], trimmed: 0};
  }
  const positions: Array<{rowIndex: number; partIndex: number; bytes: number}> = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const content = rows[rowIndex]?.content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const part = content[partIndex];
      if (part && typeof part === 'object' && (part as {type?: string}).type === 'image') {
        const data = (part as {data?: unknown}).data;
        positions.push({rowIndex, partIndex, bytes: typeof data === 'string' ? Math.ceil(data.length * 0.75) : 0});
      }
    }
  }
  if (positions.length === 0) return {rows: rows as T[], trimmed: 0};

  // Walk newest → oldest, keeping images until maxImages or maxBytes would be exceeded.
  const keep = new Set<string>();
  let keptCount = 0;
  let keptBytes = 0;
  for (let i = positions.length - 1; i >= 0; i--) {
    const pos = positions[i]!;
    if (limit.maxImages !== undefined && keptCount + 1 > limit.maxImages) continue;
    if (limit.maxBytes !== undefined && keptBytes + pos.bytes > limit.maxBytes) continue;
    keep.add(`${pos.rowIndex}:${pos.partIndex}`);
    keptCount += 1;
    keptBytes += pos.bytes;
  }

  const trimmed = positions.length - keep.size;
  if (trimmed === 0) return {rows: rows as T[], trimmed: 0};

  const out = rows.map((row, rowIndex) => {
    if (!Array.isArray(row.content)) return row;
    let rowChanged = false;
    const nextContent = row.content.map((part, partIndex) => {
      if (part && typeof part === 'object' && (part as {type?: string}).type === 'image' && !keep.has(`${rowIndex}:${partIndex}`)) {
        rowChanged = true;
        const mimeType = (part as {mimeType?: string}).mimeType;
        return {type: 'text', text: placeholder ? placeholder({...(mimeType ? {mimeType} : {})}) : DEFAULT_MEDIA_TRIM_PLACEHOLDER};
      }
      return part;
    });
    return rowChanged ? {...row, content: nextContent} : row;
  });
  return {rows: out, trimmed};
}
