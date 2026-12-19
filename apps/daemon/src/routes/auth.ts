import type {Context} from 'hono';
import {cloudAccount, syncKeys} from '../auth/cloud.ts';
import {RefreshRefusedError} from '../auth/cloud-account.ts';
import {SERVICE_API} from '../auth/service.ts';
import {serviceFetch} from '../auth/service-fetch.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {isLoopbackAddress, peerOf} from '../server/peer.ts';
import type {Env} from '../server/app.ts';
import type {RouteHandler} from './index.ts';

type Checked = {accountId: number} | {refused: Response};

function accountOf(c: Context<Env>, daemon: Daemon): Checked {
  if (!isLoopbackAddress(peerOf(c))) return {refused: c.json({error: 'Forbidden'}, 403)};
  const given = c.req.query('accountId'), accounts = daemon.data.accounts;
  if (given !== undefined && !/^\d+$/.test(given)) return {refused: c.json({error: 'accountId must be a non-negative integer'}, 400)};
  const accountId = given === undefined ? accounts.getCurrentAccountId() : Number(given);
  if (!accounts.getAccount(accountId)) return {refused: c.json({error: 'Account not found'}, 404)};
  return {accountId};
}

const isSignedOut = (error: unknown) => error instanceof DaemonError && error.code === 'UNAUTHORIZED';

/** `{accountId, accessToken, expiresAt}`, refreshed when due or when `forceRefresh` is 1, true or yes. The token is never logged. */
export const accessToken: RouteHandler = async (c, daemon, services) => {
  const checked = accountOf(c, daemon);
  if ('refused' in checked) return checked.refused;
  const {accountId} = checked, forced = /^(1|true|yes)$/i.test(c.req.query('forceRefresh') ?? ''), {logger} = daemon;
  logger.info('access token requested', {accountId, forced});
  try {
    const token = await cloudAccount(daemon, await services.bindings()).getValidAccessToken(accountId, {force: forced});
    const expiresAt = daemon.data.accounts.getSession(accountId)?.expiresAt ?? null;
    logger.info('access token issued', {accountId, forced, expiresAt});
    return c.json({accountId, accessToken: token, expiresAt});
  } catch (error) {
    if (isSignedOut(error)) {
      // A signed-out or local account has no token: callers read this as "no session" (platform/account-session.ts).
      logger.info('access token unavailable', {accountId, forced});
      c.set('expectedRefusal', true);
      return c.json({error: 'Sign in to continue.'}, 401);
    }
    if (error instanceof RefreshRefusedError) {
      logger.warn('access token rejected', {accountId, forced, reason: error.message});
      return c.json({error: error.message, ...(/revoked/i.test(error.message) ? {code: 'TOKEN_REVOKED'} : {})}, 401);
    }
    throw error;
  }
};

/** The account's photo: the form's `file` is sent on to the service, whose answer comes back as JSON. */
export const meAvatar: RouteHandler = async (c, daemon, services) => {
  const checked = accountOf(c, daemon);
  if ('refused' in checked) return checked.refused;
  const form = await c.req.formData().catch(() => null), file = form?.get('file');
  if (!(file instanceof File)) return c.json({error: 'Please choose an image to upload.'}, 400);
  let token: string;
  try {
    token = await cloudAccount(daemon, await services.bindings()).getValidAccessToken(checked.accountId);
  } catch (error) {
    if (isSignedOut(error) || error instanceof RefreshRefusedError) return c.json({error: (error as Error).message || 'Sign in to continue.'}, 401);
    throw error;
  }
  const upload = new FormData();
  upload.set('file', file, file.name);
  const reply = await serviceFetch(`${SERVICE_API}/auth/me/avatar`, {method: 'POST', headers: {authorization: `Bearer ${token}`}, body: upload, signal: AbortSignal.timeout(60_000)}).catch(() => null);
  const body = (await reply?.json().catch(() => null)) as {error?: unknown; message?: unknown} | null;
  if (reply?.ok) return c.json(body ?? {});
  const message = typeof body?.error === 'string' ? body.error : typeof body?.message === 'string' ? body.message : undefined;
  if (reply?.status === 401) return c.json({error: message ?? 'Sign in to continue.'}, 401);
  return c.json({error: message ?? 'Failed to upload profile image.'}, (reply && reply.status >= 400 && reply.status < 600 ? reply.status : 500) as 500);
};

export const syncPassphrase: RouteHandler = async (c, daemon, services) => {
  const checked = accountOf(c, daemon);
  if ('refused' in checked) return checked.refused;
  const {accountId} = checked, accounts = daemon.data.accounts, userId = accounts.getAccount(accountId)?.userId, asked = c.req.query('auxUserId');
  const signedIn = accounts.getAccount(accountId)?.mode === 'cloud' && !!userId && !!accounts.getSession(accountId);
  if (!signedIn || (asked !== undefined && asked !== userId)) return c.json({error: 'Account binding changed.'}, 401);
  try {
    const passphrase = await syncKeys(daemon, await services.bindings()).passphrase(accountId);
    if (!passphrase || accounts.getAccount(accountId)?.userId !== userId) return c.json({error: 'Sync passphrase unavailable.'}, 401);
    return c.json({accountId, passphrase, auxUserId: userId});
  } catch (error) {
    if (isSignedOut(error) || error instanceof RefreshRefusedError) return c.json({error: (error as Error).message || 'Sign in to continue.'}, 401);
    throw error;
  }
};
