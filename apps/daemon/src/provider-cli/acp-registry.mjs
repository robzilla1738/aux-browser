/* See THIRD_PARTY.md for applicable source credits. */
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const MAX_BYTES = 1024 * 1024, TIMEOUT_MS = 30_000, MAX_AGE_MS = 5 * 60_000, MAX_AGENTS = 500;
/** The distribution of a Mac with Apple silicon, Aux's only platform. */
const PLATFORM = 'darwin-aarch64';
/** The runners an npx or uvx entry needs, and where to get them. */
export const RUNNERS = Object.freeze({npx: {name: 'Node.js', url: 'https://nodejs.org/en/download'}, uvx: {name: 'uv', url: 'https://docs.astral.sh/uv/getting-started/installation/'}});

const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/, VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
/* See THIRD_PARTY.md for applicable source credits. */
const EXACT = 'v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?';
const PACKAGES = {npx: new RegExp(`^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT}$`, 'i'), uvx: new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT}$`, 'i')};
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined;
const https = value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && value.length <= 2048 ? url.href : undefined;
  } catch { return undefined; }
};
// An argument with both kinds of quote has no written form Aux can show and read back (local-agents.mjs showCommand).
const argsOf = value => value === undefined ? [] : Array.isArray(value) && value.length <= 64
  && value.every(arg => typeof arg === 'string' && arg.length <= 1024 && !(arg.includes("'") && arg.includes('"'))) ? value : undefined;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const envOf = value => {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 64) return undefined;
  const out = {};
  for (const [k, v] of entries) {
    if (!ENV_KEY.test(k) || typeof v !== 'string' || v.length > 4096) return undefined;
    out[k] = v;
  }
  return out;
};

/** How Aux would run an entry on this Mac: `{kind, argv, program, env?}` plus what installing it takes, or undefined
 * when it has nothing Aux can run here (no Mac build, an unpinned package, or malformed args/env). */
function distributionOf(distribution) {
  for (const kind of ['binary', 'npx', 'uvx']) {
    const given = distribution?.[kind];
    if (!given) continue;
    if (kind === 'binary') {
      const target = given[PLATFORM], cmd = text(target?.cmd, 1024), args = argsOf(target?.args), env = envOf(target?.env);
      if (!cmd || !args || !env) continue;
      // The archive's program, once installed where the person's PATH finds it.
      return {kind, program: path.basename(cmd), argv: [path.basename(cmd), ...args],
        ...(Object.keys(env).length ? {env} : {}),
        ...(https(target.archive) ? {download: https(target.archive)} : {})};
    }
    const args = argsOf(given.args), env = envOf(given.env);
    if (!PACKAGES[kind].test(given.package ?? '') || !args || !env) continue;
    return {kind, program: kind, argv: [kind, ...(kind === 'npx' ? ['-y'] : []), given.package, ...args],
      ...(Object.keys(env).length ? {env} : {}), package: given.package};
  }
  return undefined;
}

/** The registry's agents Aux can offer, from its JSON as data. Entries that don't read right are left out. */
export function registryAgents(json, {skip = new Set()} = {}) {
  const agents = Array.isArray(json?.agents) ? json.agents.slice(0, MAX_AGENTS) : [];
  return agents.flatMap(agent => {
    const id = ID.test(agent?.id ?? '') ? agent.id : undefined, name = text(agent?.name, 160), version = VERSION.test(agent?.version ?? '') ? agent.version : undefined;
    const run = id && name && version && !skip.has(id) ? distributionOf(agent.distribution) : undefined;
    if (!run) return [];
    const website = https(agent.website), repository = https(agent.repository);
    return [{id, name, version, description: text(agent.description, 1024) ?? '', ...(website ? {website} : {}), ...(repository ? {repository} : {}), ...run}];
  });
}

/** The registry for Settings: `list({refresh})` → `{agents, fetchedAt, offline}`. A copy fetched in the last 5 minutes
 * is used as it is (unless `refresh`); one that can't be fetched falls back to the copy on disk, marked `offline`. */
export function createAcpRegistry({file, fetch = globalThis.fetch, now = Date.now, skip}) {
  let held, pending;
  const load = () => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      return Number.isFinite(saved?.fetchedAt) && saved.registry ? saved : undefined;
    } catch { return undefined; }
  };
  const save = copy => {
    try {
      mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(copy), {mode: 0o600});
      renameSync(temporary, file);
    } catch {}
  };
  const download = async () => {
    const response = await fetch(REGISTRY_URL, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (!response.ok) throw Error(`The registry answered ${response.status}.`);
    // Read as it arrives, and given up past the limit, whether or not the server said its length.
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      // Leaving the loop cancels the rest of the body.
      if (size > MAX_BYTES) throw Error('The registry is larger than Aux reads.');
      chunks.push(chunk);
    }
    const registry = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(registry?.agents)) throw Error('The registry is not one Aux can read.');
    return {fetchedAt: now(), registry};
  };
  const view = (copy, offline) => ({agents: registryAgents(copy.registry, {skip}), fetchedAt: copy.fetchedAt, offline});
  return {
    async list({refresh = false} = {}) {
      held ??= load();
      // A copy from the future (a clock set back since) counts as old.
      const age = held ? now() - held.fetchedAt : Infinity;
      if (held && !refresh && age >= 0 && age < MAX_AGE_MS) return view(held, false);
      pending ??= download().then(copy => { held = copy; save(copy); return view(copy, false); }, error => {
        if (held) return view(held, true);
        throw Error(`Aux couldn’t reach the ACP registry (${error instanceof Error ? error.message : error}). Check your connection and try again.`);
      }).finally(() => { pending = undefined; });
      return pending;
    },
  };
}
