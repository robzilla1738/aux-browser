// Durable per-session suppression of rejected thinking/redacted_thinking signatures.
// When Anthropic (or an Anthropic-compatible endpoint) rejects a historical thinking block with
// HTTP 400 invalid signature, we fingerprint `SHA-256(kind + "\0" + signature)` and persist the
// suppressed hashes on the session (carried across compactions) so only those rejected blocks
// are stripped while future valid thinking blocks remain intact.
import {createHash} from 'node:crypto';

const THINKING_SIGNATURE_ERROR = /(?:invalid|corrupted|malformed|unexpected|modified)[^.\n]{0,80}(?:(?:thinking|redacted_thinking)[^.\n]{0,80}signature|signature[^.\n]{0,80}(?:thinking|redacted_thinking))|(?:thinking|redacted_thinking)[^.\n]{0,80}(?:invalid|corrupted|malformed|cannot be modified|signature)|signature[^.\n]{0,60}(?:thinking|redacted_thinking)[^.\n]{0,40}(?:invalid|mismatch|corrupted)/i;

/** Deterministic SHA-256 fingerprint for a thinking or redacted_thinking block's signature. */
export function thinkingFingerprint(kind: string, signature: string): string {
  return createHash('sha256').update(`${kind}\0${signature}`).digest('hex');
}

/** True when a provider 400 error specifically rejects a thinking or redacted_thinking signature. */
export function isThinkingSignatureError(errorMessage: string | undefined): boolean {
  return !!errorMessage && THINKING_SIGNATURE_ERROR.test(errorMessage);
}

interface ThinkingPart {
  type?: string;
  thinkingSignature?: unknown;
  signature?: unknown;
  data?: unknown;
}

function signatureOf(part: ThinkingPart): {kind: string; signature: string} | undefined {
  if (part.type !== 'thinking' && part.type !== 'redacted_thinking') return undefined;
  const sig = typeof part.thinkingSignature === 'string' && part.thinkingSignature.length > 0
    ? part.thinkingSignature
    : typeof part.signature === 'string' && part.signature.length > 0
      ? part.signature
      : part.type === 'redacted_thinking' && typeof part.data === 'string' && part.data.length > 0
        ? part.data
        : undefined;
  return sig ? {kind: part.type, signature: sig} : undefined;
}

/** Collect fingerprints of all signed thinking blocks in assistant messages. */
export function extractThinkingFingerprints(rows: readonly {role?: string; content?: unknown}[]): string[] {
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.role !== 'assistant' || !Array.isArray(row.content)) continue;
    for (const part of row.content) {
      if (!part || typeof part !== 'object') continue;
      const info = signatureOf(part as ThinkingPart);
      if (info) seen.add(thinkingFingerprint(info.kind, info.signature));
    }
  }
  return [...seen];
}

/** Strip only thinking blocks whose `SHA-256(kind\0signature)` appears in `suppressed`.
 * Drops assistant rows that become empty (`content: []`) after stripping so providers never reject them.
 * Returns the input array unchanged when nothing matches. */
export function stripSuppressedThinking<T extends {role: string; content?: unknown}>(
  rows: readonly T[],
  suppressed: ReadonlySet<string> | undefined,
): {rows: T[]; stripped: number} {
  if (!suppressed || suppressed.size === 0) return {rows: rows as T[], stripped: 0};
  let stripped = 0;
  const out: T[] = [];
  for (const row of rows) {
    if (row.role !== 'assistant' || !Array.isArray(row.content)) {
      out.push(row);
      continue;
    }
    let changed = false;
    const kept: unknown[] = [];
    for (const part of row.content) {
      if (part && typeof part === 'object') {
        const info = signatureOf(part as ThinkingPart);
        if (info && suppressed.has(thinkingFingerprint(info.kind, info.signature))) {
          changed = true;
          stripped += 1;
          continue;
        }
      }
      kept.push(part);
    }
    if (changed && kept.length === 0) continue;
    out.push(changed ? {...row, content: kept} : row);
  }
  return stripped > 0 ? {rows: out, stripped} : {rows: rows as T[], stripped: 0};
}

/** Serializable per-session set of suppressed thinking-signature hashes. */
export class ThinkingSignatureStore {
  readonly #hashes: Set<string>;

  constructor(initial?: readonly string[]) {
    this.#hashes = new Set((initial ?? []).filter((h): h is string => typeof h === 'string' && h.length > 0));
  }

  get hashes(): ReadonlySet<string> {
    return this.#hashes;
  }

  get size(): number {
    return this.#hashes.size;
  }

  has(hash: string): boolean {
    return this.#hashes.has(hash);
  }

  add(hash: string): boolean {
    if (this.#hashes.has(hash)) return false;
    this.#hashes.add(hash);
    return true;
  }

  /** Record all signed thinking blocks present in `rows` (e.g. from a rejected Anthropic request). */
  suppressFromRows(rows: readonly {role?: string; content?: unknown}[]): number {
    let added = 0;
    for (const hash of extractThinkingFingerprints(rows)) {
      if (this.add(hash)) added += 1;
    }
    return added;
  }

  toList(): string[] {
    return [...this.#hashes];
  }
}
