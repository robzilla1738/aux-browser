// SSH Projects: a coding agent's CLI on a Project's host. A chat there runs the host's own CLI
// under the host's own sign-in. Aux sends a key it holds only when the person turned that on for the host (`sendKeys`,
// Settings › SSH hosts), and then only into each chat's process there: the variables go on the program's input and the
// host's shell sets them before the program starts (drivers.mjs hostPreamble), never on a command line or in a file.
import {installCommandFor, parseAuthStatus, providerById} from '../provider-cli/catalog.mjs';
import type {SshHostProfile, SshHostStore} from './config.ts';
import type {RemoteWorkspace} from './remote-workspace.ts';

type Entry = {id: string; product: string; commands: string[]; statusArgs: string[] | null; login: string | null; install?: {url?: string; command?: string; anywhere?: string}};

/** The keys in Aux that a CLI on a host can use instead of a sign-in there, and the variables each one sets for it. */
export const HOST_KEYS: Readonly<Record<string, readonly {provider: string; name: string; env(key: string): Record<string, string>}[]>> = Object.freeze({
  claude: [
    {provider: 'anthropic', name: 'Anthropic', env: key => ({ANTHROPIC_API_KEY: key})},
    // Claude Code through the gateway's Anthropic API, as Vercel documents it: the key as a bearer token, no Anthropic key.
    {provider: 'vercel-ai-gateway', name: 'Vercel AI Gateway', env: key => ({ANTHROPIC_BASE_URL: 'https://ai-gateway.vercel.sh', ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: ''})},
  ],
});

/** The variables a chat's CLI on `host` gets from Aux: those of the first key the person turned on for that host that
 * Aux has; none when they turned none on. */
export async function hostKeyEnvironment(cliId: string, host: Pick<SshHostProfile, 'sendKeys'> | undefined, keyFor: (provider: string) => Promise<string | undefined>) {
  for (const choice of HOST_KEYS[cliId] ?? []) {
    if (!host?.sendKeys?.includes(choice.provider)) continue;
    const key = await keyFor(choice.provider).catch(() => undefined);
    if (key) return {provider: choice.provider, env: choice.env(key)};
  }
  return undefined;
}

export type HostAgent = {
  id: string; product: string;
  /** `missing`: not on the host's login PATH; `signed-out`: there, but its own status says no one is signed in (and no key
   * of the person's goes to it); `unknown`: its status couldn't be read. */
  state: 'ready' | 'missing' | 'signed-out' | 'unknown';
  /** What the person's own key does for it there (the provider whose key Aux sends), when one does. */
  key?: string;
  /** The one thing to do: a command run in Aux's terminal on the host, or a page to read when there is no command. */
  action?: {kind: 'install' | 'sign-in'; command: string} | {kind: 'install'; url: string};
};

/** How `entry` stands on the host: found on its login PATH, then its own status command (as detect.mjs reads it here). */
export async function agentOnHost(workspace: Pick<RemoteWorkspace, 'access' | 'ready'>, entry: Entry, keyed?: string): Promise<HostAgent> {
  const facts = await workspace.ready();
  const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const status = entry.statusArgs ? ` ${entry.statusArgs.map(q).join(' ')}` : null;
  const script = `for c in ${entry.commands.map(q).join(' ')}; do p=$(command -v "$c" 2>/dev/null) || continue; printf 'aux-found %s\\n' "$p"; `
    + `${status ? `exec "$p"${status} </dev/null` : 'exit 0'}; done; exit 127`;
  const ran = await workspace.access.run(script, {timeoutMs: 30_000});
  const out = ran.stdout.toString('utf8'), base = {id: entry.id, product: entry.product};
  if (!/^aux-found /m.test(out)) {
    const command = installCommandFor(entry, facts.os);
    return {...base, state: 'missing', ...command ? {action: {kind: 'install', command}} : entry.install?.url ? {action: {kind: 'install', url: entry.install.url}} : {}};
  }
  const parsed = parseAuthStatus(entry.id, {exitCode: ran.exitCode, stdout: out.replace(/^aux-found .*\n/m, ''), stderr: ran.stderr.toString('utf8')}) as {state: string};
  if (parsed.state === 'ready') return {...base, state: 'ready'};
  if (keyed) return {...base, state: 'ready', key: keyed};
  if (parsed.state === 'signed-out') return {...base, state: 'signed-out', ...entry.login ? {action: {kind: 'sign-in', command: entry.login}} : {}};
  return {...base, state: 'unknown'};
}

type Ssh = {storeFor(accountId: number): SshHostStore; workspaceFor(accountId: number, project: {id: string; workspacePath?: string | null} | null | undefined): RemoteWorkspace | undefined};

/** The coding agents on Projects' hosts, as the Code card and the Project page show them. A host's answer is kept a
 * little while, so a card's polls don't ask it each time: a ready CLI's for `keepMs`, one still to sign in or install for
 * `pendingMs`, so the card sees it ready soon after the person finishes in the terminal. `refresh` (Check again) asks
 * again at once, with the host's login PATH learned again, where an install puts the CLI. */
export function createHostAgents({ssh, keyFor, keepMs = 30_000, pendingMs = 5_000}: {ssh: Ssh; keyFor(accountId: number, provider: string): Promise<string | undefined>; keepMs?: number; pendingMs?: number}) {
  type Kept = {at: number; answer: Promise<HostAgent>; keep: number; relearn?: boolean};
  const kept = new Map<string, Kept>();
  const on = (accountId: number, project: {id: string; workspacePath?: string | null}, cliIds: string[], {refresh = false} = {}) => {
    const workspace = ssh.workspaceFor(accountId, project);
    if (!workspace) return undefined;
    const host = ssh.storeFor(accountId).get(workspace.hostId);
    const asks = cliIds.flatMap(id => {
      const entry = providerById(id) as Entry | undefined;
      if (!entry || id === 'local') return [];
      const key = `${accountId}\0${workspace.hostId}\0${id}`, last = kept.get(key);
      return [{id, entry, key, last: !refresh && last && Date.now() - last.at < last.keep ? last : undefined, relearn: refresh || !!last?.relearn}];
    });
    // The host's login PATH learned again (once) when a CLI there was missing: an install puts it on that PATH.
    const relearned = asks.some(ask => !ask.last && ask.relearn) ? workspace.refresh().catch(() => undefined) : undefined;
    return {host: {id: workspace.hostId, name: workspace.label}, agents: Promise.all(asks.map(({id, entry, key, last}) => {
      if (last) return last.answer;
      const answer = (async () => {
        await relearned;
        const keyed = (await hostKeyEnvironment(id, host, provider => keyFor(accountId, provider)))?.provider;
        return agentOnHost(workspace, entry, keyed);
      })().catch((): HostAgent => ({id, product: entry.product, state: 'unknown'}));
      const made: Kept = {at: Date.now(), answer, keep: keepMs};
      kept.set(key, made);
      void answer.then(found => {
        // A host that couldn't be asked is asked again next time; a CLI still to set up, again soon.
        if (found.state === 'unknown') kept.delete(key);
        else if (found.state !== 'ready') Object.assign(made, {keep: pendingMs, relearn: found.state === 'missing'});
      });
      return answer;
    }))};
  };
  return {
    on,
    /** The person's key choices for a host: each key in Aux that a CLI there can use, and whether it is sent. */
    async keyChoices(accountId: number, hostId: string) {
      const host = ssh.storeFor(accountId).get(hostId);
      if (!host) throw new Error('Saved SSH host not found.');
      const choices = await Promise.all(Object.entries(HOST_KEYS).flatMap(([cliId, keys]) => keys.map(async choice => {
        const has = !!await keyFor(accountId, choice.provider).catch(() => undefined);
        return has ? [{provider: choice.provider, name: choice.name, product: (providerById(cliId) as Entry).product, on: !!host.sendKeys?.includes(choice.provider)}] : [];
      })));
      return choices.flat();
    },
    setKey(accountId: number, hostId: string, provider: string, sent: boolean) {
      if (!Object.values(HOST_KEYS).some(keys => keys.some(choice => choice.provider === provider))) throw new Error('No CLI on a host uses this key.');
      const saved = ssh.storeFor(accountId).setSendKey(hostId, provider, sent);
      for (const key of kept.keys()) if (key.startsWith(`${accountId}\0${hostId}\0`)) kept.delete(key);
      return saved;
    },
    /** The variables a chat's CLI gets on its Project's host from the person's own key, when they turned it on there. */
    async environment(accountId: number, hostId: string, cliId: string) {
      return (await hostKeyEnvironment(cliId, ssh.storeFor(accountId).get(hostId), provider => keyFor(accountId, provider)))?.env;
    },
  };
}
export type HostAgents = ReturnType<typeof createHostAgents>;
