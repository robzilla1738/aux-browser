import os from 'node:os';
import path from 'node:path';

export const EXTENSION_ORIGIN = 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm';
declare const AUX_SERVICE_APP: string;
export const SERVICE_ORIGIN = typeof AUX_SERVICE_APP === 'string' ? AUX_SERVICE_APP : 'https://app.withaux.com';
declare const AUX_DAEMON_PORT: number;
declare const AUX_BROWSER_CDP_PORT: number;
/** The ports this build uses when the browser names none, compiled in from scripts/lib/aux-ports.json: a development
 * build's own, so it never reaches an installed Aux. */
export const BUILD_PORTS = {
  daemon: typeof AUX_DAEMON_PORT === 'number' ? AUX_DAEMON_PORT : 21520,
  browserCdp: typeof AUX_BROWSER_CDP_PORT === 'number' ? AUX_BROWSER_CDP_PORT : 45203,
};

export interface Config {
  host: '127.0.0.1' | 'localhost' | '::1';
  port: number;
  /** The browser's authenticated DevTools host, always on loopback: the browser that starts the daemon names it. */
  browserCdpHost: string;
  /** Accounts, settings, databases, transcripts. */
  controlHome: string;
  /** What the agent works in: memory pages, chat folders, skills. */
  taskHome: string;
  /** Derived files safe to delete (the local agent CLIs' detection): the user's `Library/Caches/Aux` for the product, the
   * test home's `cache` for a run given AUX_HOME, so a test never reads or writes the product's cache. */
  cacheHome: string;
  /** Persistent V8 compile-cache root (startup/compile-cache.ts): `~/Library/Caches/dev.aux.daemon-compile-cache` for
   * the product (strictly outside `~/Library/Caches/Aux`, whose fresh-home browser admission requires emptiness before
   * phase 6), and `<cacheHome>/daemon-compile-cache` for a run given AUX_HOME so tests stay inside their temp home. */
  compileCacheRoot: string;
  agentCliRunRoot: string;
  /** What Aux keeps for the agent CLIs outside its own state, where their sandbox lets them reach it: the Claude Code
   * logins' folders (provider-cli/claude-logins.mjs). */
  agentCliHome: string;
  chatFolders: string;
  /** The user's home, where their other agent tools keep agents and commands (`~/.claude/agents`, `~/.agents/commands`,
   * `~/.config/opencode/agent`), read only: the user's own for the product, the test home's `user` for a run given AUX_HOME. */
  userHome: string;
  /** The app's component version (three dot-separated numbers), stamped by the build; tests may give four. */
  version: string;
  /** More origins trusted as the product's own UI, beside the extension's and the daemon's own (tests). */
  extraTrustedOrigins: readonly string[];
  /** Installation public keys (PEM, or base64 DER SubjectPublicKeyInfo) for a daemon run without the native key helper (tests). */
  installationPublicKeys: readonly string[];
  installationPublicKeyFiles: readonly string[];
  /** Writes control/logs/daemon-<date>.log. */
  logToFile: boolean;
  /** How many agent runs may be active at once. */
  runCapacity: number;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

declare const AUX_DAEMON_VERSION: string | undefined;
export const BUILD_VERSION = typeof AUX_DAEMON_VERSION === 'string' ? AUX_DAEMON_VERSION : '0.0.0.0';

const list = (value: string | undefined) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean);

function folder(name: string, value: string) {
  if (!path.isAbsolute(value)) throw new ConfigError(`${name} must be an absolute path`);
  return path.normalize(value);
}

/** The two roots as the native host hands them over (data-layer.md, section 1), when this process has the binding. */
export function nativeStorageRoots(): {controlHome: string; taskHome: string} | undefined {
  const linked = (process as unknown as {_linkedBinding?: (name: string) => {captureStorageRoots?: () => {format?: string; layoutVersion?: number; controlHome?: string; taskHome?: string}}})._linkedBinding;
  if (typeof linked !== 'function') return undefined;
  let roots;
  try {
    roots = linked.call(process, 'aux_owned_native').captureStorageRoots?.();
  } catch {
    return undefined;
  }
  if (!roots) return undefined;
  if (roots.format !== 'aux.native.storage-roots.v1' || roots.layoutVersion !== 1 || typeof roots.controlHome !== 'string' || typeof roots.taskHome !== 'string')
    throw new ConfigError('The native host handed over storage roots in a shape this daemon does not read');
  return {controlHome: roots.controlHome, taskHome: roots.taskHome};
}

/** Variables that look like a model provider's key or endpoint. They are removed at load, so a key inherited from a
 * shell is never used and never reaches a command the agent runs. */
const PROVIDER_VARIABLE = /^(?:ANTHROPIC|OPENAI|AZURE_OPENAI|GEMINI|GOOGLE_(?:API|GENAI|GENERATIVE_AI|VERTEX)|VERTEX|XAI|GROQ|MISTRAL|DEEPSEEK|OPENROUTER|CEREBRAS|TOGETHER|FIREWORKS|HUGGINGFACE|HF|MOONSHOT|KIMI|ZAI|MINIMAX|AI_GATEWAY|VERCEL_AI|AWS_BEARER_TOKEN_BEDROCK|CLOUDFLARE_(?:API|AI)|COPILOT|GITHUB_COPILOT|NVIDIA|BASETEN|OPENCODE|QWEN|DASHSCOPE|XIAOMI|META_AI)[A-Z0-9_]*$|_API_KEY$/;
export function dropProviderVariables(env: Record<string, string | undefined> = process.env): string[] {
  const dropped = Object.keys(env).filter(name => PROVIDER_VARIABLE.test(name));
  for (const name of dropped) delete env[name];
  return dropped;
}

export function readConfig(env: Record<string, string | undefined> = process.env, native: () => {controlHome: string; taskHome: string} | undefined = nativeStorageRoots): Config {
  const home = env.AUX_HOME, fromNative = native();
  const control = fromNative?.controlHome ?? env.AUX_CONTROL_HOME ?? (home && path.join(home, 'control')), task = fromNative?.taskHome ?? env.AUX_TASK_HOME ?? (home && path.join(home, 'task'));
  if (!control || !task) throw new ConfigError('No storage roots: the native host hands them over; for a test set AUX_HOME, or both AUX_CONTROL_HOME and AUX_TASK_HOME');
  const host = env.AUX_HOST === 'localhost' || env.AUX_HOST === '::1' ? env.AUX_HOST : '127.0.0.1';
  // 0 asks the system for a free port (tests); the daemon reports the one it got.
  const port = env.AUX_PORT !== undefined && /^\d+$/.test(env.AUX_PORT) && Number(env.AUX_PORT) <= 65535 ? Number(env.AUX_PORT) : BUILD_PORTS.daemon;
  const browserCdpHost = env.AUX_BROWSER_CDP_HOST ?? `127.0.0.1:${BUILD_PORTS.browserCdp}`;
  const cdpPort = Number(/^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(browserCdpHost)?.[1]);
  if (!(cdpPort <= 65535)) throw new ConfigError('AUX_BROWSER_CDP_HOST must be 127.0.0.1:<port>');
  const capacity = env.AUX_DAEMON_RUN_CAPACITY === undefined ? 200 : Number(env.AUX_DAEMON_RUN_CAPACITY);
  if (!Number.isInteger(capacity) || capacity < 1) throw new ConfigError('AUX_DAEMON_RUN_CAPACITY must be an integer >= 1');
  const keys = env.AUX_INSTALLATION_PUBLIC_KEYS?.replaceAll('\\n', '\n');
  const own = Boolean(fromNative || !home);
  const userHome = own ? os.homedir() : path.join(home!, 'user');
  const lib = path.join(userHome, 'Library');
  const caches = path.join(lib, 'Caches');
  const cacheHome = folder('The cache home', env.AUX_CACHE_HOME ?? (own ? path.join(caches, 'Aux') : path.join(home!, 'cache')));
  return {
    host, port, browserCdpHost,
    controlHome: folder('The control home', control),
    taskHome: folder('The task home', task),
    cacheHome,
    compileCacheRoot: fromNative || (!home && !env.AUX_CACHE_HOME)
      ? path.join(caches, 'dev.aux.daemon-compile-cache')
      : path.join(cacheHome, 'daemon-compile-cache'),
    agentCliRunRoot: own ? path.join(caches, 'dev.aux.agent-cli') : path.join(home!, 'agent-cli'),
    agentCliHome: own ? path.join(lib, 'Application Support', 'dev.aux.agent-cli') : path.join(home!, 'agent-cli-home'),
    userHome,
    chatFolders: path.join(userHome, 'Aux', 'Chats'),
    version: env.AUX_DAEMON_VERSION || BUILD_VERSION,
    extraTrustedOrigins: list(env.AUX_DAEMON_TRUSTED_ORIGINS),
    installationPublicKeys: keys ? keys.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? list(keys) : [],
    installationPublicKeyFiles: list(env.AUX_INSTALLATION_PUBLIC_KEY_FILES).map(file => folder('AUX_INSTALLATION_PUBLIC_KEY_FILES', file)),
    logToFile: env.AUX_DAEMON_LOG_FILE !== '0',
    runCapacity: capacity,
  };
}

type CachedOrigins = {port: number; extra: readonly string[]; extraLen: number; trusted: Set<string>; cors: Set<string>};
const originCache = new WeakMap<Config, CachedOrigins>();

function originsFor(config: Config, port: number): CachedOrigins {
  const cached = originCache.get(config);
  if (cached && cached.port === port && cached.extra === config.extraTrustedOrigins && cached.extraLen === config.extraTrustedOrigins.length) {
    return cached;
  }
  const trusted = new Set([EXTENSION_ORIGIN, `http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`, ...config.extraTrustedOrigins]);
  const cors = new Set([...trusted, SERVICE_ORIGIN]);
  if (SERVICE_ORIGIN === 'https://app.withaux.com') cors.add('https://app.getaux.co');
  if (SERVICE_ORIGIN === 'https://dev-cloud.withaux.com') cors.add('https://dev-cloud.getaux.co');
  const next: CachedOrigins = {port, extra: config.extraTrustedOrigins, extraLen: config.extraTrustedOrigins.length, trusted, cors};
  originCache.set(config, next);
  return next;
}

/** The origins trusted as the product's own UI: the Agent extension and the daemon's own origin spelled three ways. */
export const trustedOrigins = (config: Config, port: number): Set<string> => originsFor(config, port).trusted;
/** The origins CORS admits: the trusted ones and the Aux service's app. */
export const corsOrigins = (config: Config, port: number): Set<string> => originsFor(config, port).cors;
