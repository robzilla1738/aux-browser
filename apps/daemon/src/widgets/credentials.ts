// A connection belongs to exactly one widget and destination. Nothing in an exported spec,
// an older version or a copy on a different account is sufficient to use it.
import type {WidgetSource} from '../../../shared/widgets.ts';
import {isSealed, type StateSeal} from '../data/state-seal.ts';
import {badRequest, DaemonError} from '../errors.ts';
import type {SavedWidget} from './store.ts';

export function destination(accountId: number, id: string, source: WidgetSource) {
  return JSON.stringify(['aux.widgets.auth.v1', accountId, id, source.kind, source.url, source.auth, source.header]);
}

export function saveCredential(seal: StateSeal, accountId: number, id: string, source: WidgetSource, secret: string | undefined, before?: SavedWidget) {
  const where = destination(accountId, id, source);
  if (secret === undefined) return before && destination(accountId, id, before.widget.source) === where ? before.credential : null;
  if (secret === '') return null;
  if (/[\r\n\0]/.test(secret)) throw badRequest('Use a single line for the API credential.');
  try {
    // Wrapping as JSON also lets a literal secret begin with the seal's own prefix.
    const credential = seal.seal(JSON.stringify(secret), where);
    if (isSealed(credential)) return credential;
  } catch { /* Never fall back to plaintext. Leave any existing connection in place. */ }
  throw new DaemonError('SERVICE_UNAVAILABLE', 'Unlock the Keychain and save the widget again. The credential wasn’t saved.');
}

export function openCredential(seal: StateSeal, accountId: number, {widget, credential}: SavedWidget) {
  if (!credential) return;
  const opened = seal.open(credential, destination(accountId, widget.id, widget.source));
  if (!opened) throw new Error('Couldn’t unlock the connection. Check the Keychain or enter the credential again.');
  return JSON.parse(opened) as string;
}

/** A diagnostics endpoint may echo its request headers. Check the serialized body, including
 * field names, before even a model sees it. Escaped text is compared in its JSON encoding. */
export function checkResponse(data: unknown, secret?: string): void {
  const body = JSON.stringify(data);
  if (body === undefined) throw new Error('The source returned no data.');
  if (secret && body.includes(JSON.stringify(secret).slice(1, -1))) {
    throw new Error('The service echoed its credential. Choose a different data path.');
  }
}
