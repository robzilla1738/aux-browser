// Signed HTTP webhook trigger route for proactive routines: `POST /webhooks/routines/:id`.
// Mounted outside the frozen 49-route HTTP contract in `server/app.ts`; authenticates via
// per-routine HMAC-SHA256 (`X-Aux-Signature-256` / `X-Hub-Signature-256`) or `Authorization: Bearer`.
import type {Context} from 'hono';
import type {Daemon} from '../daemon.ts';
import {MAX_WEBHOOK_BODY_BYTES} from '../engine/routine-triggers.ts';
import {errorBody} from '../server/app.ts';
import type {Api} from '../trpc/api.ts';

const WEBHOOK_PATH_RE = /^\/webhooks\/routines\/([^/]+)$/;

async function readBoundedBody(request: Request, limit: number): Promise<{ok: true; bytes: Buffer} | {ok: false; reason: 'too_large'}> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > limit) return {ok: false, reason: 'too_large'};
  if (!request.body) return {ok: true, bytes: Buffer.alloc(0)};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return {ok: false, reason: 'too_large'};
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return {ok: true, bytes: Buffer.concat(chunks)};
}

export async function handleRoutineWebhook(daemon: Daemon, getApi: () => Promise<Api>, c: Context): Promise<Response> {
  const match = WEBHOOK_PATH_RE.exec(c.req.path);
  if (!match) return c.json(errorBody('NOT_FOUND', 'API not found'), 404);
  if (c.req.method !== 'POST') return c.json(errorBody('METHOD_NOT_SUPPORTED', 'Webhook triggers require POST.'), 405);

  let routineId: string;
  try { routineId = decodeURIComponent(match[1]!); } catch { return c.json(errorBody('BAD_REQUEST', 'Invalid routine id.'), 400); }
  if (!routineId) return c.json(errorBody('BAD_REQUEST', 'Invalid routine id.'), 400);

  const accountParam = c.req.query('accountId');
  let requestedAccountId: number | undefined;
  if (accountParam !== undefined) {
    if (!/^\d+$/.test(accountParam) || !Number.isSafeInteger(Number(accountParam))) {
      return c.json(errorBody('BAD_REQUEST', 'accountId must be a non-negative integer'), 400);
    }
    requestedAccountId = Number(accountParam);
  }

  const read = await readBoundedBody(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
  if (!read.ok) {
    return c.json({error: {code: 'PAYLOAD_TOO_LARGE', message: 'Webhook payload exceeds 1 MiB limit.'}}, 413);
  }

  const api = await getApi();
  const bindings = await api.bindings();
  const {routineStore} = await import('../namespaces/routines.ts');
  const outcome = await routineStore(daemon, bindings).webhook.handle({
    routineId,
    accountId: requestedAccountId,
    rawBody: read.bytes,
    contentType: c.req.header('content-type') ?? '',
    headers: {
      authorization: c.req.header('authorization'),
      auxSignature: c.req.header('x-aux-signature-256'),
      hubSignature: c.req.header('x-hub-signature-256'),
      deliveryId: c.req.header('x-aux-delivery') ?? c.req.header('x-github-delivery') ?? c.req.header('x-request-id'),
      eventName: c.req.header('x-aux-event') ?? c.req.header('x-github-event'),
    },
  });

  if (outcome.status !== 'accepted') {
    c.set('expectedRefusal', true);
    return outcome.status === 'not_found'
      ? c.json(errorBody('NOT_FOUND', outcome.message), 404)
      : c.json(errorBody('UNAUTHORIZED', outcome.message), 401);
  }
  return c.json({ok: true, routineId, occurrence: outcome.occurrence, triggered: outcome.triggered}, 202);
}
