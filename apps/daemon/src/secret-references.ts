import {randomBytes} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {accessSync, constants, statSync} from 'node:fs';
import type {Launcher} from './tools/shell.ts';
import * as grammar from '../../../vendor/aux-daemon/secret-reference.mjs';

/** The reference a value holds, and its text before it (`Bearer `); the grammar is shared with the pages' redaction. */
export const referenceIn: (value: string) => {prefix: string; reference: string} | undefined = grammar.referenceIn;
export const holdsReference = (value: unknown): boolean => grammar.holdsReference(value);
/** Where 1Password's installers put `op` (Homebrew on Apple silicon, the package and Intel Homebrew), before the login PATH. */
const OP_FOLDERS = ['/opt/homebrew/bin', '/usr/local/bin'];
const READ_MS = 120_000, IDLE_MS = 10 * 60_000, LONGEST_MS = 12 * 60 * 60_000;
/** A read that failed answers the same for this long, so a page that lists again (or several at once) asks 1Password once. */
const FAILED_MS = 15_000;
const OP_PASSTHROUGH_ENV = ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_HOST', 'OP_CONNECT_TOKEN', 'OP_ACCOUNT', 'OP_BIOMETRIC_UNLOCK_ENABLED'] as const;

export type ReferenceProblem = 'not-installed' | 'signed-out' | 'app' | 'not-found' | 'denied' | 'failed';
/** A reference that could not be read, in words the Settings row and the chat show as they are. */
export class SecretReferenceError extends Error {
  readonly problem: ReferenceProblem;
  constructor(problem: ReferenceProblem, message: string) {
    super(message);
    this.name = 'SecretReferenceError';
    this.problem = problem;
  }
}

/** op's own complaint (its `[ERROR] <date> <time>` prefix dropped) as one of the problems, each with what to do. */
export function referenceProblem(reference: string, stderr: string): SecretReferenceError {
  const said = stderr.trim().split('\n').at(-1)?.replace(/^\[ERROR\]\s+\S+\s+\S+\s+/, '') ?? '';
  const is = (pattern: RegExp) => pattern.test(said);
  if (is(/prompt dismissed|authoriz\w* (?:denied|declined|timeout|timed out)|not authoriz|user cancel/i))
    return new SecretReferenceError('denied', 'The 1Password request wasn’t approved. Try again and approve it in 1Password.');
  if (is(/desktop app|1password app|integrat/i))
    return new SecretReferenceError('app', 'Open the 1Password app and turn on Settings › Developer › Integrate with 1Password CLI, then try again.');
  if (is(/not (?:currently )?signed in|no accounts? (?:configured|found)|sign ?in|session expired/i))
    return new SecretReferenceError('signed-out', 'Sign in to the 1Password app, then try again.');
  if (is(/could not find|isn't (?:an? )?(?:item|vault|field)|no (?:item|vault|field)|does not have a field|invalid secret reference|not found/i))
    return new SecretReferenceError('not-found', `1Password has no ${reference}. Copy the field’s secret reference in 1Password and try again.`);
  return new SecretReferenceError('failed', `1Password couldn’t read ${reference}${said ? `: ${said}` : '.'}`);
}

const executable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

function opEnv(): Record<string, string> {
  const env: Record<string, string> = {PATH: '/usr/bin:/bin', HOME: homedir()};
  for (const key of OP_PASSTHROUGH_ENV) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

/** The daemon's reader: `launcher` is the daemon's (the supervised launcher in the product); `loginPath` the account's
 * login-shell PATH, asked only when `op` is in neither usual folder. */
export function createSecretReferences({launcher, loginPath, now = Date.now, folders = OP_FOLDERS}: {launcher: Launcher; loginPath(): Promise<string | undefined>; now?: () => number; folders?: readonly string[]}) {
  const held = new Map<string, {value: string; read: number; drop: NodeJS.Timeout}>(), reading = new Map<string, Promise<string>>();
  const failed = new Map<string, {error: unknown; at: number}>();
  let op: string | undefined;
  const findOp = async () => {
    if (op && executable(op)) return op;
    const searched = [...folders, ...(await loginPath().catch(() => undefined) ?? '').split(':').filter(folder => path.isAbsolute(folder))];
    return op = searched.map(folder => path.join(folder, 'op')).find(executable);
  };
  const keep = (reference: string, value: string, read: number) => {
    clearTimeout(held.get(reference)?.drop);
    const ttl = Math.min(IDLE_MS, read + LONGEST_MS - now());
    if (ttl <= 0) {
      held.delete(reference);
      return;
    }
    held.set(reference, {value, read, drop: setTimeout(() => held.delete(reference), ttl).unref()});
  };
  const run = async (reference: string) => {
    const file = await findOp();
    if (!file) throw new SecretReferenceError('not-installed', 'The 1Password CLI isn’t installed. Install it (brew install 1password-cli), turn on Settings › Developer › Integrate with 1Password CLI in the 1Password app, then try again.');
    const out: Buffer[] = [], err: Buffer[] = [];
    let launched;
    try {
      launched = launcher(file, ['read', '--no-newline', reference], {cwd: '/', env: opEnv(), onStdout: chunk => out.push(chunk), onStderr: chunk => err.push(chunk)});
    } catch (error) {
      throw new SecretReferenceError('failed', `1Password couldn’t be asked for ${reference}: ${(error as Error).message}`);
    }
    // The approval waits for the person; 1Password gives up on its own well within this.
    const timer = setTimeout(() => launched.kill('SIGKILL'), READ_MS);
    const {exitCode} = await launched.done.finally(() => clearTimeout(timer)).catch(error => {
      throw new SecretReferenceError('failed', `1Password couldn’t be asked for ${reference}: ${(error as Error).message}`);
    });
    const value = Buffer.concat(out).toString('utf8');
    if (exitCode !== 0 || !value) throw referenceProblem(reference, Buffer.concat(err).toString('utf8'));
    return value;
  };

  /** Resolve 2+ references in a single `op inject --cache=false` invocation (1 Touch ID prompt). */
  const runBatchInject = async (references: readonly string[]): Promise<Map<string, string> | undefined> => {
    const file = await findOp();
    if (!file) throw new SecretReferenceError('not-installed', 'The 1Password CLI isn’t installed. Install it (brew install 1password-cli), turn on Settings › Developer › Integrate with 1Password CLI in the 1Password app, then try again.');
    const nonce = randomBytes(16).toString('hex');
    const startTag = (idx: number) => `<<AUX_OP_${idx}_${nonce}>>`;
    const endTag = (idx: number) => `<<AUX_OP_END_${idx}_${nonce}>>`;
    const template = references.map((ref, idx) => `${startTag(idx)}{{ ${ref} }}${endTag(idx)}`).join('\n');

    const out: Buffer[] = [], err: Buffer[] = [];
    let launched;
    try {
      launched = launcher(file, ['inject', '--cache=false'], {
        cwd: '/',
        env: opEnv(),
        stdin: 'pipe',
        onStdout: chunk => out.push(chunk),
        onStderr: chunk => err.push(chunk),
      });
    } catch {
      return undefined;
    }
    if (!launched.stdin) {
      launched.kill('SIGKILL');
      await launched.done.catch(() => {});
      return undefined;
    }
    const timer = setTimeout(() => launched.kill('SIGKILL'), READ_MS);
    try {
      launched.stdin.end(template, 'utf8');
      const {exitCode} = await launched.done;
      const stderrText = Buffer.concat(err).toString('utf8');
      if (exitCode !== 0) {
        // Older `op` CLI builds or mocks that reject `--cache=false` or `inject` fall back to `op read`.
        if (/unknown flag|unknown command|flag provided but not defined|unrecognized/i.test(stderrText)) return undefined;
        const classified = referenceProblem(references[0]!, stderrText);
        // Whole-batch auth/setup denials fail immediately; item-level errors (not-found/failed) fall back to
        // per-ref `op read` so valid references resolve cleanly and only the actually missing ref errors.
        if (classified.problem === 'not-installed' || classified.problem === 'signed-out' || classified.problem === 'app' || classified.problem === 'denied') {
          throw classified;
        }
        return undefined;
      }
      const stdoutText = Buffer.concat(out).toString('utf8');
      const resolved = new Map<string, string>();
      let cursor = 0;
      for (let idx = 0; idx < references.length; idx++) {
        const sTag = startTag(idx), eTag = endTag(idx);
        const sPos = stdoutText.indexOf(sTag, cursor);
        if (sPos < 0) return undefined;
        const valStart = sPos + sTag.length;
        const ePos = stdoutText.indexOf(eTag, valStart);
        if (ePos < 0) return undefined;
        const val = stdoutText.slice(valStart, ePos);
        if (!val) return undefined;
        resolved.set(references[idx]!, val);
        cursor = ePos + eTag.length;
      }
      return resolved;
    } finally {
      clearTimeout(timer);
    }
  };

  /** The reference's value: the one held while it is fresh, else read now (one read at a time per reference). `fresh`
   * reads again whatever is held or last failed, as a key check does. */
  async function resolve(reference: string, {fresh = false}: {fresh?: boolean} = {}): Promise<string> {
    const kept = held.get(reference), last = failed.get(reference);
    if (!fresh && kept && now() - kept.read < LONGEST_MS) {
      keep(reference, kept.value, kept.read);
      return kept.value;
    }
    if (!fresh && last && now() - last.at < FAILED_MS) throw last.error;
    let pending = reading.get(reference);
    if (!pending) {
      const current = pending = run(reference).then(value => {
        if (reading.get(reference) === current) {
          failed.delete(reference);
          keep(reference, value, now());
        }
        return value;
      }, error => {
        if (reading.get(reference) === current) failed.set(reference, {error, at: now()});
        throw error;
      }).finally(() => {
        if (reading.get(reference) === current) reading.delete(reference);
      });
      reading.set(reference, current);
    }
    return pending;
  }

  /** Resolve multiple `op://` references in a single `op inject --cache=false` batch (1 Touch ID prompt). */
  async function resolveMany(references: readonly string[], {fresh = false}: {fresh?: boolean} = {}): Promise<Map<string, string>> {
    const unique = [...new Set(references.filter(Boolean))];
    const results = new Map<string, string>();
    const toBatch: string[] = [];
    const inFlight: string[] = [];

    for (const ref of unique) {
      const kept = held.get(ref), last = failed.get(ref);
      if (!fresh && kept && now() - kept.read < LONGEST_MS) {
        keep(ref, kept.value, kept.read);
        results.set(ref, kept.value);
        continue;
      }
      if (!fresh && last && now() - last.at < FAILED_MS) throw last.error;
      if (reading.has(ref)) inFlight.push(ref);
      else toBatch.push(ref);
    }

    if (toBatch.length === 1) {
      results.set(toBatch[0]!, await resolve(toBatch[0]!, {fresh}));
    } else if (toBatch.length >= 2) {
      // Register shared deferred promises in `reading` so concurrent callers join the single batch prompt.
      const resolvers = new Map<string, PromiseWithResolvers<string>>();
      for (const ref of toBatch) {
        const deferred = Promise.withResolvers<string>();
        deferred.promise.catch(() => {});
        resolvers.set(ref, deferred);
        reading.set(ref, deferred.promise);
      }
      try {
        const batched = await runBatchInject(toBatch);
        if (batched) {
          const readAt = now();
          for (const ref of toBatch) {
            const val = batched.get(ref)!;
            failed.delete(ref);
            keep(ref, val, readAt);
            results.set(ref, val);
            if (reading.get(ref) === resolvers.get(ref)!.promise) reading.delete(ref);
            resolvers.get(ref)!.resolve(val);
          }
        } else {
          // Clean fallback to individual `op read --no-newline` calls: settle every ref so valid refs succeed
          // and cache cleanly without poisoning them when a single sibling ref is missing.
          for (const ref of toBatch) {
            if (reading.get(ref) === resolvers.get(ref)!.promise) reading.delete(ref);
          }
          let firstError: unknown;
          for (const ref of toBatch) {
            try {
              const val = await resolve(ref, {fresh});
              results.set(ref, val);
              resolvers.get(ref)!.resolve(val);
            } catch (error) {
              firstError ??= error;
              resolvers.get(ref)!.reject(error);
            }
          }
          if (firstError !== undefined) throw firstError;
        }
      } catch (error) {
        const failedAt = now();
        for (const ref of toBatch) {
          if (results.has(ref)) continue;
          if (reading.get(ref) === resolvers.get(ref)!.promise) {
            reading.delete(ref);
            failed.set(ref, {error, at: failedAt});
          }
          resolvers.get(ref)!.reject(error);
        }
        throw error;
      }
    }

    for (const ref of inFlight) {
      results.set(ref, await resolve(ref, {fresh}));
    }
    return results;
  }

  /** A stored value as it is sent: a plain one as it is, one holding a reference with the reference read in its place. */
  async function resolveValue(value: string, options?: {fresh?: boolean}): Promise<string> {
    const found = referenceIn(value);
    return found ? found.prefix + await resolve(found.reference, options) : value;
  }

  /** Resolve all reference-bearing entries of a record in ONE batched `op inject --cache=false` call. */
  async function resolveValues(values: Record<string, string>, options?: {fresh?: boolean}): Promise<Record<string, string>> {
    const entries = Object.entries(values);
    const refs: string[] = [];
    const parsed = entries.map(([key, value]) => {
      const found = referenceIn(value);
      if (found) refs.push(found.reference);
      return {key, value, found};
    });
    if (refs.length === 0) return {...values};
    const resolved = await resolveMany(refs, options);
    const out: Record<string, string> = {};
    for (const {key, value, found} of parsed) {
      out[key] = found ? found.prefix + resolved.get(found.reference)! : value;
    }
    return out;
  }

  /** The held value of a value's reference, never asking 1Password: for background upkeep, which must not raise a prompt. */
  function peek(value: string): string | undefined {
    const found = referenceIn(value), kept = found && held.get(found.reference);
    return found ? kept && now() - kept.read < LONGEST_MS ? found.prefix + kept.value : undefined : value;
  }
  /** Drops the value of a reference-bearing stored secret that is removed or replaced, and invalidates in-flight reads for it. */
  function forget(value: string): void {
    const found = referenceIn(value);
    if (!found) return;
    const kept = held.get(found.reference);
    if (kept) clearTimeout(kept.drop);
    held.delete(found.reference);
    failed.delete(found.reference);
    reading.delete(found.reference);
  }
  /** Drops every cached secret value and remembered failure, and invalidates all in-flight reads (sign-out, account removal). */
  function clear(): void {
    for (const kept of held.values()) clearTimeout(kept.drop);
    held.clear();
    failed.clear();
    reading.clear();
  }
  return {resolve, resolveMany, resolveValue, resolveValues, peek, forget, clear};
}
export type SecretReferences = ReturnType<typeof createSecretReferences>;

const made = new WeakMap<object, Promise<SecretReferences>>();
/** The daemon's one reader, on its launcher (a direct start outside Aux), so a value is held once for every account. */
export function secretReferences(daemon: {launcher?: Launcher | undefined}): Promise<SecretReferences> {
  let found = made.get(daemon);
  if (!found) made.set(daemon, found = (async () => {
    const launcher = daemon.launcher ?? (await import('./direct-launcher.ts')).directLauncher;
    return createSecretReferences({launcher, loginPath: async () => (await import('./mcp/mcp.ts')).launcherHost(launcher).loginShellPath?.()});
  })());
  return found;
}
/** Forgets one reference-bearing secret on `daemon` if its reader has been created. */
export async function forgetSecretReference(daemon: {launcher?: Launcher | undefined}, value: string | undefined): Promise<void> {
  if (!value) return;
  const found = made.get(daemon);
  if (found) (await found).forget(value);
}
/** Clears every cached secret reference on `daemon` if its reader has been created. */
export async function clearSecretReferences(daemon: {launcher?: Launcher | undefined}): Promise<void> {
  const found = made.get(daemon);
  if (found) (await found).clear();
}
