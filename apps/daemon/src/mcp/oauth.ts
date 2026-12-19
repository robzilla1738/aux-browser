import {createHash} from 'node:crypto';
import type {OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import type {OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens} from '@modelcontextprotocol/sdk/shared/auth.js';
import {assertSecureKey, MAX_SECURE_VALUE, mcpSecureName, SECURE_STORE_FAILED} from '../secure-families.ts';
import type {SecureStore} from '../secure-store.ts';
import type {McpServer} from './mcp.ts';
import {isAllowedMcpUrl} from './url.ts';

export const OAUTH_REQUEST_TIMEOUT_MS = 60_000;
const MOST_REDIRECTS = 5;

/** One server's OAuth state as stored. */
export type McpSecrets = {identity?: string; clientInformation?: OAuthClientInformationMixed; tokens?: OAuthTokens; codeVerifier?: string; clientSecret?: string};

type KeyFamily = 'legacy' | 'v2';
const DIGEST = /^[0-9a-f]{64}$/;
const keyPrefix = (accountId: number, family: KeyFamily) => family === 'legacy' ? `mcp:${accountId}:` : `mcp:v2:${accountId}:`;
const indexKey = (accountId: number, family: KeyFamily) => {
  const key = family === 'legacy' ? `mcp:index:${accountId}` : `mcp:v2:index:${accountId}`;
  assertSecureKey(key);
  return key;
};
const entry = (accountId: number, server: string) => {
  if (!server) throw new Error('An MCP server needs a non-empty name.');
  const family: KeyFamily = mcpSecureName(server) ? 'legacy' : 'v2';
  // JSON preserves lone UTF-16 surrogates; hashing a raw UTF-8 replacement character would conflate distinct names.
  const part = family === 'legacy' ? server : createHash('sha256').update('aux.mcp.oauth.name.v2\0').update(JSON.stringify(server)).digest('hex');
  const key = keyPrefix(accountId, family) + part;
  assertSecureKey(key);
  return {key, part, family};
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const FIELDS: Record<keyof McpSecrets, (value: unknown) => boolean> = {
  identity: value => typeof value === 'string',
  clientInformation: value => isRecord(value) && typeof value.client_id === 'string',
  tokens: value => isRecord(value) && typeof value.access_token === 'string' && typeof value.token_type === 'string',
  codeVerifier: value => typeof value === 'string',
  clientSecret: value => typeof value === 'string',
};

/** A server's identity: its URL as `new URL` writes it and the configured client id, so changing either starts over. */
export function mcpIdentity(server: McpServer): string {
  if (server.transport !== 'streamable-http') return '';
  const clientId = server.auth.type === 'auto' ? (server.auth.clientId ?? '') : '';
  return `${new URL(server.url).href}|${clientId}`;
}

/** The account's MCP OAuth state in the secure store. */
export function createMcpSecrets(store: SecureStore, beforeUpdate?: (accountId: number) => void, onForgetSecret?: (value: string) => void) {
  const generations = new Map<string, number>();
  const generationOf = (key: string) => {
    const generation = generations.get(key) ?? 0;
    generations.set(key, generation);
    return generation;
  };
  const storedClientSecret = (key: string): string | undefined => {
    if (!onForgetSecret) return undefined;
    try {
      const text = store.read(key);
      if (text === undefined) return undefined;
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) && typeof parsed.clientSecret === 'string' ? parsed.clientSecret : undefined;
    } catch {
      return undefined;
    }
  };

  /** The stored value, checked; one that is not what it should be is an error, as today. */
  function readValue(accountId: number, server: string): McpSecrets {
    const key = entry(accountId, server).key;
    generationOf(key);
    const text = store.read(key);
    if (text === undefined) return {};
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (!isRecord(value) || Object.entries(value).some(([name, field]) => !Object.hasOwn(FIELDS, name) || !FIELDS[name as keyof McpSecrets](field)))
      throw new Error(`Stored OAuth credential for '${server}' is invalid.`);
    return value as McpSecrets;
  }

  const readIndex = (accountId: number, family: KeyFamily): string[] => {
    const text = store.read(indexKey(accountId, family));
    if (text === undefined) return [];
    let names: unknown;
    try {
      names = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('The stored MCP credential index is invalid.');
    }
    if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && (family === 'legacy' ? mcpSecureName(name) : DIGEST.test(name)))) {
      throw new Error('The stored MCP credential index is invalid.');
    }
    return [...new Set(names as string[])];
  };
  const writeIndex = (accountId: number, family: KeyFamily, names: string[]) => {
    const key = indexKey(accountId, family), data = JSON.stringify([...new Set(names)].sort());
    if (Buffer.byteLength(data) > MAX_SECURE_VALUE) throw new Error(SECURE_STORE_FAILED);
    if (names.length) store.save(key, data);
    else store.clear(key);
  };

  /** The value for this identity: a value stored for another reads as empty, and the next write replaces it. */
  const valueFor = (accountId: number, server: string, identity: string): McpSecrets => {
    const value = readValue(accountId, server);
    return value.identity === undefined || value.identity === identity ? value : {};
  };

  /** Read, change and write one server's value; the first write adds it to the index. `since` is the generation the caller started at. */
  function update(accountId: number, server: string, identity: string, change: (value: McpSecrets) => McpSecrets, since = generationOf(entry(accountId, server).key)): void {
    beforeUpdate?.(accountId);
    const {key, family, part} = entry(accountId, server);
    if (generationOf(key) !== since) throw new Error('The OAuth credential changed while it was being updated.');
    const next = {...change(valueFor(accountId, server, identity)), identity};
    for (const name of Object.keys(next) as (keyof McpSecrets)[]) if (next[name] === undefined) delete next[name];
    const data = JSON.stringify(next);
    if (Buffer.byteLength(data) > MAX_SECURE_VALUE) throw new Error(SECURE_STORE_FAILED);
    const index = readIndex(accountId, family);
    // Index first: a failed value write leaves a removable empty entry, never an undiscoverable credential.
    if (!index.includes(part)) writeIndex(accountId, family, [...index, part]);
    store.save(key, data);
  }

  /** Removes a server's stored state; an update already under way cannot write it back. */
  function clear(accountId: number, server: string): void {
    const {key, family, part} = entry(accountId, server);
    const previous = storedClientSecret(key);
    generations.set(key, generationOf(key) + 1);
    if (previous) onForgetSecret?.(previous);
    store.clear(key);
    writeIndex(accountId, family, readIndex(accountId, family).filter(name => name !== part));
  }

  return {
    read: valueFor,
    update,
    generationOf: (accountId: number, server: string) => generationOf(entry(accountId, server).key),
    clear,
    /** Removes a stored code verifier, keeping the rest of the value as it was stored. */
    clearCodeVerifier(accountId: number, server: string): void {
      const value = readValue(accountId, server);
      if (value.codeVerifier !== undefined) update(accountId, server, value.identity ?? '', ({codeVerifier: _, ...rest}) => rest);
    },
    /** Stores a client secret the user supplied, trimmed; an empty one removes it. */
    setClientSecret(accountId: number, server: string, settings: McpServer, secret: string): void {
      const trimmed = secret.trim(), previous = storedClientSecret(entry(accountId, server).key);
      update(accountId, server, mcpIdentity(settings), ({clientSecret: _, ...value}) => (trimmed ? {...value, clientSecret: trimmed} : value));
      if (previous && previous !== trimmed) onForgetSecret?.(previous);
    },
    /** Every server's state of an account, when the account is removed. */
    clearAccount(accountId: number): void {
      const families = ['legacy', 'v2'] as const;
      const keys = new Set([...generations.keys()].filter(key => families.some(family => key.startsWith(keyPrefix(accountId, family)))));
      // Invalidate even a flow that has not saved anything yet, including when a later native clear fails.
      for (const key of keys) generations.set(key, generationOf(key) + 1);
      for (const family of families) for (const part of readIndex(accountId, family)) {
        const key = keyPrefix(accountId, family) + part;
        if (!keys.has(key)) generations.set(key, generationOf(key) + 1);
        keys.add(key);
      }
      if (onForgetSecret) for (const key of keys) {
        const previous = storedClientSecret(key);
        if (previous) onForgetSecret(previous);
      }
      for (const key of keys) store.clear(key);
      // Keep both indexes until every known entry clears, so a partially failed clear remains retryable.
      for (const family of families) store.clear(indexKey(accountId, family));
    },
  };
}
export type McpSecretStore = ReturnType<typeof createMcpSecrets>;


/** Fetch for remote MCP servers: HTTPS, or HTTP on the person's own network (mcp/url.ts).
 * Redirects are followed as a browser follows them, to another host too (identity providers hand off across hosts); each hop
 * meets the same address rule. On a move to another host the request's credentials (Authorization, Cookie) are dropped so a
 * token meant for one server never reaches another; on the same host they stay, whatever the scheme, as in 709
 * (`https://localhost` to `http://localhost`, or `http://h` to `https://h`). 303, and 301/302 after a POST, continue as a GET
 * without a body. */
export async function secureMcpFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  let url = new URL(input instanceof Request ? input.url : input);
  const body = init.body !== undefined ? init.body : input instanceof Request && input.body !== null ? await input.clone().arrayBuffer() : undefined;
  let request: RequestInit = {
    ...(input instanceof Request ? {method: input.method, headers: new Headers(input.headers), signal: input.signal} : {}),
    ...init,
    ...(init.headers !== undefined ? {headers: new Headers(init.headers)} : {}),
    ...(input instanceof Request && init.signal === undefined ? {signal: input.signal} : {}),
    ...(body !== undefined ? {body} : {}),
  };
  for (let redirects = 0; ; redirects++) {
    if (!isAllowedMcpUrl(url)) throw new TypeError(`MCP requests must use HTTPS: ${url.origin}`);
    const response = await fetch(url, {...request, redirect: 'manual'});
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    if (redirects >= MOST_REDIRECTS) throw new TypeError('Too many redirects.');
    const next = new URL(location, url);
    const method = (request.method ?? 'GET').toUpperCase();
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      const {body: _body, ...rest} = request;
      request = {...rest, method: 'GET'};
    }
    if (next.host !== url.host) {
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      request = {...request, headers};
    }
    url = next;
  }
}

export function secureOAuthFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS), signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
  return secureMcpFetch(input, {...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout});
}

type ProviderOptions = {accountId: number; serverName: string; settings: McpServer; state?: string; onRedirect?: (url: URL) => void};

/** The SDK's OAuth client provider for one server, its state in the secure store under the server's identity. The client
 * secret goes through `resolveSecret` each time the SDK asks for it, which reads one holding a 1Password reference
 * (secret-references.ts resolveValue; passed in, so this module loads before ready without the reader). */
export function mcpOAuthProviderClass(secrets: McpSecretStore, redirectUrl: () => string, resolveSecret?: (value: string) => Promise<string>) {
  return class McpOAuthProvider implements OAuthClientProvider {
    readonly #accountId: number;
    readonly #server: string;
    readonly #settings: McpServer;
    readonly #identity: string;
    /** The credential's generation when this flow began: a clear meanwhile makes its later writes fail. */
    readonly #since: number;
    readonly #state: string | undefined;
    readonly #onRedirect: ((url: URL) => void) | undefined;

    constructor({accountId, serverName, settings, state, onRedirect}: ProviderOptions) {
      this.#accountId = accountId;
      this.#server = serverName;
      this.#settings = settings;
      this.#identity = mcpIdentity(settings);
      this.#since = secrets.generationOf(accountId, serverName);
      this.#state = state;
      this.#onRedirect = onRedirect;
    }

    get redirectUrl(): string {
      return redirectUrl();
    }

    get clientMetadata(): OAuthClientMetadata {
      return {client_name: 'Aux Browser', redirect_uris: [redirectUrl()], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']};
    }

    state(): string {
      return this.#state ?? crypto.randomUUID();
    }

    #value(): McpSecrets {
      return secrets.read(this.#accountId, this.#server, this.#identity);
    }

    #update(change: (value: McpSecrets) => McpSecrets): void {
      secrets.update(this.#accountId, this.#server, this.#identity, change, this.#since);
    }

    /** With a client id in the server's settings, that id and the stored secret; else the registration made earlier. */
    async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
      const {clientInformation, clientSecret} = this.#value();
      const auth = this.#settings.transport === 'streamable-http' ? this.#settings.auth : undefined;
      if (!(auth?.type === 'auto' && auth.clientId)) return clientInformation;
      if (!clientSecret) return {client_id: auth.clientId};
      return {client_id: auth.clientId, client_secret: resolveSecret ? await resolveSecret(clientSecret) : clientSecret};
    }

    saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
      this.#update(value => ({...value, clientInformation}));
    }

    tokens(): OAuthTokens | undefined {
      return this.#value().tokens;
    }

    saveTokens(tokens: OAuthTokens): void {
      this.#update(value => ({...value, tokens}));
    }

    redirectToAuthorization(authorizationUrl: URL): void {
      if (!isAllowedMcpUrl(authorizationUrl)) throw new Error('OAuth authorization endpoints must use HTTPS, or HTTP on your own network.');
      this.#onRedirect?.(authorizationUrl);
    }

    saveCodeVerifier(codeVerifier: string): void {
      this.#update(value => ({...value, codeVerifier}));
    }

    codeVerifier(): string {
      const verifier = this.#value().codeVerifier;
      if (!verifier) throw new Error('No code verifier saved for this MCP server.');
      return verifier;
    }
  };
}
export type McpOAuthProviderClass = ReturnType<typeof mcpOAuthProviderClass>;
