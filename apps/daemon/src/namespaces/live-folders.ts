import {accessSync, constants} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {LiveSourceError, type GitHubConnection} from '../../../shared/live-folder.ts';
import type {Bindings} from '../bindings.ts';
import type {SecretReferences} from '../secret-references.ts';
import type {Daemon} from '../daemon.ts';
import {managedProducers} from '../lifecycle/producers.ts';
import {githubLogin} from '../live-folders/github.ts';
import {createLiveFolders, LIVE_FOLDERS_DRIVE_PATH, LIVE_TIMING, LiveFoldersError, type LiveFolders} from '../live-folders/runtime.ts';
import type {SpacesSettled} from '../sync/organization.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {organizationSync, syncDrive} from './sync.ts';

export const NEEDS_BINDINGS = true;
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** The saved GitHub token's place among the account's keys (credentials.json): Keychain-held, and synced with Sync API keys. */
export const GITHUB_TOKEN_ID = 'service:github';
const GITHUB = 'github.com';
/** gh asked for its token as a person's shell would, never for a token in the daemon's own environment. */
const TOKEN_ENV = {GH_HOST: GITHUB, GH_TOKEN: '', GITHUB_TOKEN: '', GH_REPO: '', GH_PROMPT_DISABLED: '1'};
const GH_FOLDERS = ['/opt/homebrew/bin', '/usr/local/bin'];
/** How long gh's token is used before gh is asked again, and how long a token's login is trusted. */
const GH_TOKEN_MS = 10 * 60_000, LOGIN_MS = 30 * 60_000;

const executable = (file: string) => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };

/** The GitHub CLI's sign-in: its token for github.com, read through the daemon's launcher (a direct start outside Aux). */
function githubCli(daemon: Daemon) {
  let held: {token: string | null; at: number} | undefined, asking: Promise<string | null> | undefined;
  const find = async () => {
    const {launcherHost} = await import('../mcp/mcp.ts'), launcher = daemon.launcher ?? (await import('../direct-launcher.ts')).directLauncher;
    const login = await Promise.resolve(launcherHost(launcher).loginShellPath?.()).catch(() => undefined);
    const folders = [...GH_FOLDERS, ...(login ?? '').split(':').filter(folder => path.isAbsolute(folder))];
    return {launcher, file: folders.map(folder => path.join(folder, 'gh')).find(executable), PATH: [...new Set([...folders, '/usr/bin', '/bin'])].join(':')};
  };
  const ask = async (): Promise<string | null> => {
    const {launcher, file, PATH} = await find();
    if (!file) return null;
    const out: Buffer[] = [], err: Buffer[] = [];
    const launched = launcher(file, ['auth', 'token', '--hostname', GITHUB], {cwd: '/', env: {PATH, HOME: homedir(), ...TOKEN_ENV}, onStdout: chunk => out.push(chunk), onStderr: chunk => err.push(chunk)});
    const timer = setTimeout(() => launched.kill('SIGKILL'), 10_000);
    const {exitCode} = await launched.done.finally(() => clearTimeout(timer)).catch(() => ({exitCode: 1}));
    const token = Buffer.concat(out).toString('utf8').trim();
    if (exitCode === 0 && token && !/\s/.test(token)) return token;
    // Signed out is the usual answer; gh's own words say which.
    daemon.logger.info('[LiveFolders] the GitHub CLI has no token for github.com', {said: Buffer.concat(err).toString('utf8').trim().slice(0, 200)});
    return null;
  };
  return {
    token(): Promise<string | null> {
      if (held && Date.now() - held.at < GH_TOKEN_MS) return Promise.resolve(held.token);
      return asking ??= ask().catch(() => null).then(token => { held = {token, at: Date.now()}; return token; }).finally(() => { asking = undefined; });
    },
    /** The token gh gave last, however long ago (undefined: never asked), asking nothing. */
    held: () => held?.token,
    forget() { held = undefined; },
  };
}
type GitHubCli = ReturnType<typeof githubCli>;

export function githubAccess({saved, store, references, cli, loginOf}: {
  saved(accountId: number): string | undefined | Promise<string | undefined>;
  store(accountId: number, token: string | null): Promise<void>;
  references: {
    resolveValue: SecretReferences['resolveValue'];
    peek(value: string): string | undefined | Promise<string | undefined>;
    forget(value: string): void | Promise<void>;
  };
  cli: Pick<GitHubCli, 'token' | 'held' | 'forget'>;
  loginOf(token: string): Promise<string | null>;
}): GitHub {
  const github: GitHub = {
    async token(accountId, interactive) {
      const value = await saved(accountId);
      if (value) return interactive ? references.resolveValue(value).catch(() => null) : (await references.peek(value)) ?? null;
      return cli.token();
    },
    async connection(accountId, check = false) {
      const value = await saved(accountId);
      if (value) {
        const token = check ? await references.resolveValue(value).catch(() => null) : (await references.peek(value)) ?? null;
        // Not read since 1Password last forgot it: saved, as far as can be told without asking.
        if (!token && !check) return {via: 'token', tokenSaved: true};
        const login = token && await loginOf(token);
        return login ? {via: 'token', login, tokenSaved: true} : {via: 'token', tokenSaved: true, message: token ? 'GitHub didn’t accept the saved token.' : 'The saved token couldn’t be read.'};
      }
      if (check) cli.forget();
      const held = check ? undefined : cli.held(), token = held === undefined ? await cli.token() : held, login = token && await loginOf(token);
      return login ? {via: 'cli', login, tokenSaved: false} : {via: 'none', tokenSaved: false, ...token ? {message: 'GitHub didn’t accept the GitHub CLI’s sign-in. Run gh auth login again.'} : {}};
    },
    async save(accountId, token) {
      const before = await saved(accountId);
      await store(accountId, token);
      // The value 1Password gave for the token replaced is dropped.
      if (before && before !== token) await references.forget(before);
      return github.connection(accountId, true);
    },
  };
  return github;
}

const made = new WeakMap<Daemon, Promise<{runtime: LiveFolders; github: GitHub}>>();
type GitHub = {token(accountId: number, interactive: boolean): Promise<string | null>; connection(accountId: number, check?: boolean): Promise<GitHubConnection>;
  save(accountId: number, token: string | null): Promise<GitHubConnection>};

export function liveFolders(daemon: Daemon, bindings: Bindings) {
  let runtime = made.get(daemon);
  if (!runtime) made.set(daemon, runtime = (async () => {
    const [organization, drive, {sha256Hex}] = await Promise.all([organizationSync(daemon, bindings), syncDrive(daemon, bindings), import('../sync/drive.ts')]);
    const cli = githubCli(daemon);
    const loadManagers = () => import('./models.ts').then(({modelManagers}) => modelManagers(daemon, bindings));
    const loadRefs = () => import('../secret-references.ts').then(({secretReferences}) => secretReferences(daemon));
    const references = {
      resolveValue: async (value: string, options?: {fresh?: boolean}) => (await loadRefs()).resolveValue(value, options),
      peek: async (value: string) => (await loadRefs()).peek(value),
      forget: async (value: string) => (await import('../secret-references.ts')).forgetSecretReference(daemon, value),
    };
    const producers = managedProducers(daemon), {accounts, paths} = daemon.data;
    const saved = async (accountId: number) => {
      const credential = (await loadManagers())(accountId).credentials.get(GITHUB_TOKEN_ID);
      return credential?.type === 'api_key' && credential.key ? credential.key : undefined;
    };
    const logins = new Map<string, {login: string | null; at: number}>();
    const loginOf = async (token: string) => {
      const known = logins.get(token);
      if (known && Date.now() - known.at < LOGIN_MS) return known.login;
      const login = await githubLogin(token, globalThis.fetch, AbortSignal.timeout(10_000)).catch(() => undefined);
      if (login !== undefined) logins.set(token, {login, at: Date.now()});
      return login ?? null;
    };
    const github = githubAccess({saved, references, cli, loginOf, async store(accountId, token) {
      const credentials = (await loadManagers())(accountId).credentials;
      if (token) await credentials.setAsync(GITHUB_TOKEN_ID, {type: 'api_key', key: token});
      else await credentials.removeAsync(GITHUB_TOKEN_ID);
    }});
    const runtime = createLiveFolders({
      browser: accountId => organization.browser(accountId),
      exclusive: (accountId, work) => organization.exclusive(accountId, work),
      // What the browser applied from here is a local change for Spaces sync, which carries it to the account's other Macs.
      organizationChanged: accountId => organization.changed(accountId, {origin: 'local'}),
      listChanged: accountId => void daemon.bus.emit('live-folders:changed', {accountId}),
      controlRoot: paths.accountRoot,
      write: work => daemon.boundary.awaited(work),
      schedule: (work, ms) => producers.timer(work, ms),
      accounts: () => accounts.allAccountIds(),
      fetch: globalThis.fetch,
      githubToken: (accountId, interactive) => github.token(accountId, interactive),
      cloud: {
        enabled: accountId => organization.syncsSpaces(accountId),
        async read(accountId) {
          const head = await drive.head(accountId), entry = head && head !== 'not-modified' ? head.files.find(file => file.path === LIVE_FOLDERS_DRIVE_PATH) : undefined;
          return entry ? {sha: entry.sha256, bytes: await drive.download(accountId, LIVE_FOLDERS_DRIVE_PATH)} : null;
        },
        write: (accountId, bytes, expected) => drive.upload(accountId, LIVE_FOLDERS_DRIVE_PATH, bytes, expected),
        sha: bytes => sha256Hex(bytes),
      },
      log: (message, fields) => daemon.logger.info(`[LiveFolders] ${message}`, fields),
    });
    return {runtime, github};
  })());
  return runtime;
}

/** Starts the checks (§3.2): every minute, each folder that is due; each organization change, from this Mac or brought by
 * Spaces sync, settles the folders; each settled Spaces pass merges the account's copy on Drive. */
export async function startLiveFolders(daemon: Daemon, bindings: Bindings) {
  const [{runtime}, organization] = await Promise.all([liveFolders(daemon, bindings), organizationSync(daemon, bindings)]), producers = managedProducers(daemon);
  producers.subscribe<import('../bridge.ts').OrganizationSyncChanged>(listener => daemon.bridge.onOrganizationSyncChanged(listener), ({connection}) => runtime.organizationChanged(connection.accountId));
  producers.subscribe<SpacesSettled>(listener => organization.onSpacesSettled(listener), ({accountId}) => void runtime.sync(accountId).catch(() => {}));
  producers.timer(() => runtime.tick(), LIVE_TIMING.tickMs, true);
  daemon.onStop('intervals', () => runtime.close());
  // Off the start path: the first checks wait for nothing.
  producers.timer(() => runtime.start(), 5000);
}

/** A runtime refusal as the API's error. */
function asTrpc(error: unknown): never {
  if (error instanceof LiveSourceError) throw new TRPCError({code: 'UNPROCESSABLE_CONTENT', message: error.message, cause: error});
  if (error instanceof LiveFoldersError) {
    const code = error.code === 'NOT_FOUND' ? 'NOT_FOUND' : error.code === 'INVALID' ? 'UNPROCESSABLE_CONTENT' : error.code === 'REFUSED' ? 'CONFLICT' : 'SERVICE_UNAVAILABLE';
    throw new TRPCError({code, message: error.message, cause: error});
  }
  throw error;
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const {runtime, github} = await liveFolders(daemon, bindings), procedure = core.accountProcedure;
  // Checked in full by parseSource, whose words Settings shows.
  const source = z.object({kind: z.enum(['feed', 'github'])}).passthrough();
  return {
    // `checkGithub`: the person opened the page, so how GitHub is reached is asked afresh; a list read again because something
    // changed reports it from what is held.
    list: procedure.input(z.object({checkGithub: z.boolean().optional()})).query(async ({ctx, input}) => runtime.list(ctx.accountId, await github.connection(ctx.accountId, !!input.checkGithub))),
    marks: procedure.query(({ctx}) => runtime.marks(ctx.accountId)),
    preview: procedure.input(z.object({source})).mutation(({ctx, input}) => runtime.preview(ctx.accountId, input.source).catch(asTrpc)),
    create: procedure.input(z.object({spaceId: UUID, source, title: z.string().max(1000).optional()}))
      .mutation(({ctx, input}) => runtime.create(ctx.accountId, {spaceId: input.spaceId, source: input.source, ...input.title ? {title: input.title} : {}}).catch(asTrpc)),
    // A live folder that isn't in this Mac's sidebar, put in a Space.
    place: procedure.input(z.object({id: UUID, spaceId: UUID})).mutation(({ctx, input}) => runtime.place(ctx.accountId, input.id, input.spaceId).catch(asTrpc)),
    update: procedure.input(z.object({id: UUID, source})).mutation(({ctx, input}) => runtime.edit(ctx.accountId, input.id, input.source).catch(asTrpc)),
    remove: procedure.input(z.object({id: UUID})).mutation(({ctx, input}) => runtime.remove(ctx.accountId, input.id).catch(asTrpc)),
    // Refresh names one folder; a window coming forward asks for the ones not checked in the last two minutes.
    refresh: procedure.input(z.object({id: UUID.optional(), stale: z.boolean().optional()}))
      .mutation(({ctx, input}) => runtime.refresh(ctx.accountId, {...input.id ? {id: input.id} : {}, stale: !!input.stale, interactive: !input.stale}).catch(asTrpc)),
    markRead: procedure.input(z.object({entryIds: z.array(UUID).max(10_000).optional(), id: UUID.optional()}))
      .mutation(({ctx, input}) => runtime.markRead(ctx.accountId, {...input.entryIds ? {entryIds: input.entryIds} : {}, ...input.id ? {id: input.id} : {}})),
    // Settings › Experiments' Live folders switch, which the extension's worker tells at each connection and each change.
    setSwitchedOn: procedure.input(z.object({on: z.boolean()})).mutation(({ctx, input}) => runtime.setSwitchedOn(ctx.accountId, input.on)),
    setGithubToken: procedure.input(z.object({token: z.string().trim().min(1).max(4096).nullable()}))
      .mutation(({ctx, input}) => github.save(ctx.accountId, input.token)),
  } as unknown as ProcedureRecord;
}
