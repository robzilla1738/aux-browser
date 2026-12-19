// In-thread `request_secret` tool and session secret store.
// Secrets provided by the user (directly or via 1Password `op://` reference) NEVER touch the
// chat transcript, SQLite, WebSocket broadcasts, or LLM context. They are delivered strictly via:
// - `env`: in-process memory injected into child tool processes (bash/bg_start), OR
// - `file`: a `0600` temp file under `<taskDir>/secrets/` with automatic seven-day expiry & cleanup.
import {randomBytes} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';

const LEGACY_TTL_MS = 24 * 60 * 60_000;
export const SECRET_FILE_TTL_MS = 7 * LEGACY_TTL_MS;

export interface SecretRequestPayload {
  name: string;
  label: string;
  description?: string | undefined;
  delivery: 'env' | 'file';
  envVar?: string | undefined;
  filename?: string | undefined;
  format?: 'text' | 'multiline' | 'json' | 'env' | undefined;
  lifetimeSeconds: number;
  supportsOnePassword: boolean;
}

export type SecretRequestAnswer =
  | {mode: 'value'; value: string}
  | {mode: 'onepassword'; reference: string}
  | {mode: 'cancel'};

export interface StoredSecretHandle {
  handle: string;
  name: string;
  delivery: 'env' | 'file';
  envVar?: string;
  filePath?: string;
  expiresAt: number;
}

const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function sanitizeEnvName(raw: string | undefined, fallbackName: string): string {
  const candidate = (raw?.trim() || fallbackName.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, ''));
  if (SAFE_ENV_NAME.test(candidate)) return candidate;
  const cleaned = candidate.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[0-9]+/, '');
  return cleaned && SAFE_ENV_NAME.test(cleaned) ? cleaned : 'AUX_SECRET';
}

function sanitizeFilename(raw: string | undefined, fallbackName: string): string {
  const base = path.basename((raw?.trim() || fallbackName.trim() || 'secret')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return base && base !== '.' && base !== '..' ? base : 'secret.txt';
}

/** Delete any expired `0600` secret temp files older than `ttlMs` (default seven days). */
export function sweepExpiredSecretFiles(secretsDir: string, ttlMs = SECRET_FILE_TTL_MS, now = Date.now()): number {
  if (!existsSync(secretsDir)) return 0;
  let removed = 0;
  try {
    for (const entry of readdirSync(secretsDir)) {
      const full = path.join(secretsDir, entry);
      try {
        const st = statSync(full);
        // Never extend the lifetime of an orphan left by an earlier build.
        const limit = entry.startsWith('sec7_') ? ttlMs : Math.min(LEGACY_TTL_MS, ttlMs);
        if (st.isFile() && now - st.mtimeMs >= limit) {
          rmSync(full, {force: true});
          removed += 1;
        }
      } catch {
        // Ignore racing deletes.
      }
    }
  } catch {
    // Ignore unreadable directory.
  }
  return removed;
}

export interface SessionSecretStore {
  storeEnv(name: string, envVar: string | undefined, value: string, now?: number): StoredSecretHandle;
  storeFile(name: string, filename: string | undefined, value: string, now?: number): StoredSecretHandle;
  /** Current unexpired env vars for injecting into local tool subprocesses (never exposed to LLM). */
  envOverrides(now?: number): Record<string, string>;
  nextExpiry(): number | undefined;
  /** Remove expired files and memory entries. */
  sweep(now?: number): void;
  /** Securely clear memory and unlink all temp secret files owned by this session. */
  dispose(): void;
}

export function createSessionSecretStore(secretsDir: string, ttlMs = SECRET_FILE_TTL_MS): SessionSecretStore {
  const envEntries = new Map<string, {envVar: string; value: string; expiresAt: number}>();
  const filePaths = new Map<string, {filePath: string; expiresAt: number}>();

  const sweep = (now = Date.now()) => {
    for (const [handle, entry] of envEntries) {
      if (now >= entry.expiresAt) envEntries.delete(handle);
    }
    for (const [handle, entry] of filePaths) {
      if (now >= entry.expiresAt) {
        filePaths.delete(handle);
        try { rmSync(entry.filePath, {force: true}); } catch {}
      }
    }
    sweepExpiredSecretFiles(secretsDir, ttlMs, now);
  };

  return {
    storeEnv(name, envVar, value, now = Date.now()) {
      sweep(now);
      const handle = `sec_${randomBytes(8).toString('hex')}`;
      const normalized = sanitizeEnvName(envVar, name);
      const expiresAt = now + ttlMs;
      envEntries.set(handle, {envVar: normalized, value, expiresAt});
      return {handle, name, delivery: 'env', envVar: normalized, expiresAt};
    },

    storeFile(name, filename, value, now = Date.now()) {
      sweep(now);
      mkdirSync(secretsDir, {recursive: true, mode: 0o700});
      try { chmodSync(secretsDir, 0o700); } catch {}
      const handle = `sec_${randomBytes(8).toString('hex')}`;
      const safeName = sanitizeFilename(filename, name);
      const filePath = path.join(secretsDir, `sec7_${handle.slice(4)}-${safeName}`);
      writeFileSync(filePath, value, {encoding: 'utf8', mode: 0o600});
      chmodSync(filePath, 0o600);
      const expiresAt = now + ttlMs;
      filePaths.set(handle, {filePath, expiresAt});
      return {handle, name, delivery: 'file', filePath, expiresAt};
    },

    envOverrides(now = Date.now()) {
      sweep(now);
      const out: Record<string, string> = {};
      for (const entry of envEntries.values()) {
        if (now < entry.expiresAt) out[entry.envVar] = entry.value;
      }
      return out;
    },

    nextExpiry() {
      let next = Infinity;
      for (const value of envEntries.values()) next = Math.min(next, value.expiresAt);
      for (const value of filePaths.values()) next = Math.min(next, value.expiresAt);
      return Number.isFinite(next) ? next : undefined;
    },

    sweep,

    dispose() {
      envEntries.clear();
      for (const entry of filePaths.values()) {
        try { rmSync(entry.filePath, {force: true}); } catch {}
      }
      filePaths.clear();
    },
  };
}

// A toolset is routinely evicted after five minutes. Only retain the small store
// across those evictions, never the toolset, chat, provider or shell. The timer
// also cleans up files for chats which are never opened again.
export function createChatSecretStores() {
  type Entry = {accountId: number; chatId: string; hostId: string | undefined; store: SessionSecretStore; timer?: NodeJS.Timeout};
  const entries = new Map<string, Entry>();
  function clear(accountId?: number, chatId?: string) {
    for (const [key, entry] of entries) {
      if (accountId !== undefined && entry.accountId !== accountId) continue;
      if (chatId !== undefined && entry.chatId !== chatId) continue;
      clearTimeout(entry.timer);
      entry.store.dispose();
      entries.delete(key);
    }
  }
  function forChat(accountId: number, chatId: string, hostId: string | undefined, dir: string): SessionSecretStore {
    const key = JSON.stringify([accountId, chatId]);
    const current = () => {
      const entry = entries.get(key);
      return entry?.hostId === hostId ? entry : undefined;
    };
    if (entries.has(key) && !current()) clear(accountId, chatId);
    if (!current()) sweepExpiredSecretFiles(dir);
    function save(write: (store: SessionSecretStore) => StoredSecretHandle) {
      let entry = current();
      if (!entry) {
        clear(accountId, chatId);
        entry = {accountId, chatId, hostId, store: createSessionSecretStore(dir)};
      }
      const result = write(entry.store);
      entries.set(key, entry);
      schedule(entry);
      return result;
    }
    function schedule(entry: Entry) {
      clearTimeout(entry.timer);
      const expiry = entry.store.nextExpiry();
      if (expiry === undefined) return clear(accountId, chatId);
      entry.timer = setTimeout(() => {
        if (entry !== current()) return;
        entry.store.sweep();
        schedule(entry);
      }, Math.max(1, expiry - Date.now())).unref();
    }
    return {
      storeEnv: (...args) => save(store => store.storeEnv(...args)),
      storeFile: (...args) => save(store => store.storeFile(...args)),
      envOverrides: now => current()?.store.envOverrides(now) ?? {},
      nextExpiry: () => current()?.store.nextExpiry(),
      sweep: now => current()?.store.sweep(now),
      dispose: () => clear(accountId, chatId),
    };
  }
  return {forChat, clear};
}

const REQUEST_SECRET_PARAMETERS = Type.Object({
  name: Type.String({description: 'Short identifier for the secret (e.g. "STRIPE_API_KEY" or "npm_token").'}),
  label: Type.String({description: 'Human-readable label shown on the secret prompt card.'}),
  description: Type.Optional(Type.String({description: 'Why this secret is needed and how it will be used.'})),
  delivery: Type.Optional(Type.Union([Type.Literal('env'), Type.Literal('file')], {
    description: 'How the secret should be provided to subsequent commands: "env" (injected as an environment variable) or "file" (written to a 0600 temp file with up to seven days of availability for this chat). Defaults to "env".',
  })),
  envVar: Type.Optional(Type.String({description: 'Target environment variable name when delivery is "env".'})),
  filename: Type.Optional(Type.String({description: 'Suggested filename when delivery is "file" (e.g. ".env" or "cert.pem").'})),
  format: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('multiline'), Type.Literal('json'), Type.Literal('env')])),
});

export interface RequestSecretToolDeps {
  suspend(kind: 'secret-request', toolCallId: string, request: SecretRequestPayload, options?: {signal?: AbortSignal}): Promise<unknown>;
  secretStore: SessionSecretStore;
  resolveOnePassword?: ((reference: string) => Promise<string>) | undefined;
  supportsOnePassword?: boolean;
}

/** Creates the in-thread `request_secret` tool. Never returns or logs plaintext secret values. */
export function createRequestSecretTool(deps: RequestSecretToolDeps): AgentTool<typeof REQUEST_SECRET_PARAMETERS> {
  return {
    name: 'request_secret',
    label: 'Request secret',
    description: 'Securely ask the user for a secret (API key, token, certificate, or 1Password reference) without exposing the secret value in chat history or LLM context. Delivers it via an environment variable for shell commands or a 0600 temporary file (up to seven days in this chat while Aux is running).',
    parameters: REQUEST_SECRET_PARAMETERS,
    async execute(toolCallId, params, signal) {
      const delivery = params.delivery ?? 'env';
      const request: SecretRequestPayload = {
        name: params.name,
        lifetimeSeconds: SECRET_FILE_TTL_MS / 1000,
        label: params.label,
        ...params.description ? {description: params.description} : {},
        delivery,
        ...params.envVar ? {envVar: params.envVar} : {},
        ...params.filename ? {filename: params.filename} : {},
        ...params.format ? {format: params.format} : {},
        supportsOnePassword: deps.supportsOnePassword ?? Boolean(deps.resolveOnePassword),
      };

      let rawAnswer: unknown;
      try {
        rawAnswer = await deps.suspend('secret-request', toolCallId, request, signal ? {signal} : undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The user declined to provide the secret.';
        return {
          content: [{type: 'text', text: `Secret request "${params.label}" was cancelled: ${message}`}],
          details: {provided: false, cancelled: true, name: params.name},
          isError: false,
        };
      }

      const answer = (rawAnswer ?? {}) as Partial<SecretRequestAnswer>;
      if (answer.mode === 'cancel') {
        return {
          content: [{type: 'text', text: `The user cancelled the secret request for "${params.label}".`}],
          details: {provided: false, cancelled: true, name: params.name},
          isError: false,
        };
      }

      let secretValue: string;
      if (answer.mode === 'onepassword') {
        if (typeof answer.reference !== 'string' || !answer.reference.trim()) {
          return {
            content: [{type: 'text', text: `No 1Password reference was supplied for "${params.label}".`}],
            details: {provided: false, name: params.name},
            isError: true,
          };
        }
        if (!deps.resolveOnePassword) {
          return {
            content: [{type: 'text', text: '1Password secret resolution is unavailable in this environment.'}],
            details: {provided: false, name: params.name},
            isError: true,
          };
        }
        secretValue = await deps.resolveOnePassword(answer.reference.trim());
      } else if (answer.mode === 'value' && typeof answer.value === 'string' && answer.value.length > 0) {
        secretValue = answer.value;
      } else {
        return {
          content: [{type: 'text', text: `No secret value was provided for "${params.label}".`}],
          details: {provided: false, cancelled: true, name: params.name},
          isError: false,
        };
      }

      const stored = delivery === 'file'
        ? deps.secretStore.storeFile(params.name, params.filename, secretValue)
        : deps.secretStore.storeEnv(params.name, params.envVar, secretValue);

      const expiryIso = new Date(stored.expiresAt).toISOString();
      const summary = stored.delivery === 'file'
        ? `Secret "${params.label}" was securely saved to a mode 0600 file at ${stored.filePath} (handle: ${stored.handle}, expires ${expiryIso}). Do not print or echo its contents to stdout.`
        : `Secret "${params.label}" is now available in shell commands via environment variable $${stored.envVar} (handle: ${stored.handle}, expires ${expiryIso}). Do not echo its value to stdout.`;

      // Strictly metadata only — NEVER include secretValue or raw 1Password reference!
      return {
        content: [{type: 'text', text: summary}],
        details: {
          provided: true,
          handle: stored.handle,
          delivery: stored.delivery,
          ...(stored.envVar ? {envVar: stored.envVar} : {}),
          ...(stored.filePath ? {filePath: stored.filePath} : {}),
          expiresAt: stored.expiresAt,
        },
      };
    },
  };
}
