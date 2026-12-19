import { z } from 'zod';
import { PROCEDURES } from '../contract/table.gen.ts';
import { BOOKMARKS_PROCEDURE } from './bookmarks.ts';
import { CLAIM_LIVE_ACTIVITY } from './live-activity.ts';
import { PREVIEW_ALERTS_PROCEDURE } from './preview-alerts.ts';

export const ENVELOPE_MAX_BYTES = 102_400;
export const REASSEMBLY_MAX_BYTES = 33_554_432;
export const MAX_SEGMENTS = 512;

// sealed-v3 is the relay carrying version 3 handshakes: an account's pairings migrate to post-quantum Remote Control only then
// (namespaces/remote-control.ts), since a migrated pairing resumes through the relay with version 3 alone.
export const RELAY_GATED_FEATURES: readonly string[] = Object.freeze(['dev-server-stop-v1', 'sealed-v3', 'terminal-stream-v1', 'swarm-events-v1', 'native-sessions-events-v1', 'widgets-events-v1']);
const PHONE_ONLY: ReadonlySet<string> = new Set([CLAIM_LIVE_ACTIVITY, PREVIEW_ALERTS_PROCEDURE, BOOKMARKS_PROCEDURE]);
export const isAllowedProcedure = (path: string) => Object.hasOwn(PROCEDURES, path) || PHONE_ONLY.has(path);

const WS_PATHS = [/^\/agents\/chat\/([^/?#]+)(?:\?.*)?$/, /^\/ws\/sessions\/([^/?#]+)(?:\?.*)?$/, /^\/ws\/event-bus(?:\?.*)?$/, /^\/sessions\/([^/?#]+)\/files(?:\?.*)?$/, /^\/code\/terminal\/([^/?#]+)(?:\?.*)?$/];
export const LIVE_VIEW_PATH = /^\/sessions\/([^/?#]{1,256})\/live-view$/;
export const PREVIEW_STREAM_PATH = /^\/sessions\/([^/?#]{1,256})\/previews\/([a-f0-9]{32})$/;
// Advertise new event patterns only while the relay accepts them. Older relays
// close the entire sealed channel on an unrecognized subscription.
const PHONE_EVENTS = (pattern: string) => pattern.startsWith('session:') || pattern.startsWith('swarm:') || pattern === 'nativeSessions.changed' || pattern === 'widgets:changed';
/** True for the WebSocket paths the Mac opens; the event bus only when it names its patterns and every one is one the
 * phone may follow (the socket honours each `pattern`, so each is checked). */
export function isAllowedWsPath(path: string) {
  if (LIVE_VIEW_PATH.test(path) || PREVIEW_STREAM_PATH.test(path)) return true;
  if (!WS_PATHS.some(pattern => pattern.test(path))) return false;
  if (!WS_PATHS[2]!.test(path)) return true;
  const patterns = new URL(path, 'https://remote.invalid').searchParams.getAll('pattern');
  return patterns.length > 0 && patterns.every(PHONE_EVENTS);
}

const rpc = z.object({ ch: z.literal('rpc'), id: z.string().min(1), dir: z.enum(['req', 'res']), path: z.string().min(1).optional(), payload: z.unknown().optional(),
  seg: z.boolean().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional() });
const ws = z.object({ ch: z.literal('ws'), id: z.string().min(1), dir: z.enum(['open', 'frame', 'close']), path: z.string().min(1).optional(), payload: z.unknown().optional(),
  code: z.number().int().optional(), reason: z.string().optional() });
const ping = z.object({ ch: z.enum(['ping', 'pong']) });
const seg = z.object({ ch: z.literal('seg'), id: z.string().min(1), i: z.number().int().min(0), n: z.number().int().min(1).max(MAX_SEGMENTS), data: z.string().min(1) });
// The Mac renews its host token over the open socket ({ch:'auth',token}); the relay answers {ch:'auth',ok,expiresAt}.
// A daemon that never sends it reconnects when its token expires, as before; one that does keeps its streams.
const auth = z.object({ ch: z.literal('auth'), token: z.string().min(1).max(4096).optional(), ok: z.boolean().optional(), expiresAt: z.number().int().optional() });
export const envelopeSchema = z.discriminatedUnion('ch', [rpc, ws, ping, seg, auth]);
export type Envelope = z.infer<typeof envelopeSchema>;
export type RpcEnvelope = z.infer<typeof rpc>;
export type WsEnvelope = z.infer<typeof ws>;
export type AuthEnvelope = z.infer<typeof auth>;

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/** One envelope as wire frames: itself, or segments of at most 75 KB that never split a UTF-8 character. */
export function encodeEnvelope(envelope: Envelope): string[] {
  const json = JSON.stringify(envelope);
  if (bytes(json) <= ENVELOPE_MAX_BYTES) return [json];
  const raw = Buffer.from(json, 'utf8');
  if (raw.length > REASSEMBLY_MAX_BYTES) throw new Error('Remote Control payload exceeds reassembly cap');
  const step = Math.floor(ENVELOPE_MAX_BYTES * 0.75), parts: string[] = [];
  for (let at = 0; at < raw.length;) {
    let end = Math.min(at + step, raw.length);
    while (end < raw.length && end > at && (raw[end]! & 0xc0) === 0x80) end--;
    parts.push(raw.subarray(at, end).toString('utf8'));
    at = end;
  }
  if (parts.length > MAX_SEGMENTS) throw new Error('Remote Control payload exceeds reassembly cap');
  const id = crypto.randomUUID();
  return parts.map((data, i) => JSON.stringify({ ch: 'seg', id, i, n: parts.length, data }));
}

/** Frames to envelopes, joining segments; anything malformed or over a cap is dropped (null). */
export class Reassembler {
  #parts = new Map<string, { n: number; parts: string[]; bytes: number }>();
  get pending() { return this.#parts.size; }
  push(frame: string): Envelope | null {
    if (bytes(frame) > ENVELOPE_MAX_BYTES) return null;
    let value: unknown;
    try { value = JSON.parse(frame); } catch { return null; }
    const parsed = envelopeSchema.safeParse(value);
    if (!parsed.success) return null;
    const envelope = parsed.data;
    if (envelope.ch !== 'seg') return envelope;
    const entry = this.#parts.get(envelope.id) ?? { n: envelope.n, parts: [], bytes: 0 };
    if (entry.n !== envelope.n || envelope.i >= envelope.n || entry.parts[envelope.i] != null) { this.#parts.delete(envelope.id); return null; }
    entry.bytes += bytes(envelope.data);
    if (entry.bytes > REASSEMBLY_MAX_BYTES || (!this.#parts.has(envelope.id) && this.#parts.size >= 64)) { this.#parts.delete(envelope.id); return null; }
    entry.parts[envelope.i] = envelope.data;
    this.#parts.set(envelope.id, entry);
    if (entry.parts.filter(part => part != null).length !== entry.n) return null;
    this.#parts.delete(envelope.id);
    try {
      const whole = envelopeSchema.safeParse(JSON.parse(entry.parts.join('')));
      return whole.success && whole.data.ch !== 'seg' ? whole.data : null;
    } catch { return null; }
  }
}
