/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync, realpathSync, statSync} from 'node:fs';
import {chmod, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {AGENTS, isAux, type McpEnv} from '../developers/aux-mcp.ts';
import {parseJsonc, setJsonc} from '../developers/jsonc.ts';
import {parseToml} from '../native-sessions/readers/codex.mjs';
import type {McpServer} from './mcp.ts';

export type CliMcpId =
  | 'claude' | 'codex' | 'cursor' | 'opencode' | 'gemini'
  | 'grok' | 'droid' | 'antigravity' | 'muse' | 'pi' | 't3';

export type CliMcpFormat = 'json' | 'jsonc' | 'toml' | 'opencode' | 't3';

export type CliMcpEnv = McpEnv & {
  PI_CODING_AGENT_DIR?: string | undefined;
  T3_HOME?: string | undefined;
};

export interface CliMcpTarget {
  cliId: CliMcpId;
  label: string;
  writable: boolean;
  format: CliMcpFormat;
  commands: readonly string[];
  folder?(env: CliMcpEnv): string;
  files(env: CliMcpEnv): string[];
}

export interface DiscoveredServerFull {
  name: string;
  normalizedName: string;
  transport: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface DiscoveredServerPublic {
  name: string;
  normalizedName: string;
  transport: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  envKeys: string[];
  url?: string;
  headerKeys: string[];
  status: 'new' | 'synced' | 'conflict';
  auxName?: string;
  conflictReason?: string;
}

export interface CliMcpDiscoveryEntry {
  cliId: CliMcpId;
  label: string;
  installed: boolean;
  writable: boolean;
  configPath: string;
  format: CliMcpFormat;
  error?: string;
  servers: DiscoveredServerPublic[];
}

export interface CliDuplicateSource {
  cliId: CliMcpId;
  label: string;
  configPath: string;
  serverName: string;
  matchBy: 'name' | 'command' | 'url';
}

export interface CliDuplicateSummary {
  name: string;
  cliId: CliMcpId;
  label: string;
  configPath: string;
  cliServerName: string;
  matchBy: 'name' | 'command' | 'url';
}

const set = (value: string | undefined) => value?.trim() || undefined;
const homeOf = (env: McpEnv, ...parts: string[]) => path.join(env.HOME, ...parts);
const isObj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const stringRecord = (value: unknown): Record<string, string> => {
  if (!isObj(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return out;
};
const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Normalize a CLI MCP server name to Aux's `mcpServerNameSchema` (`[A-Za-z0-9_-]`, 1..64, no proto keys). */
export function normalizeMcpServerName(raw: string): string {
  const cleaned = String(raw ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!cleaned || cleaned === '__proto__' || cleaned === 'constructor' || cleaned === 'prototype') return 'server';
  return cleaned;
}

/** Map aux-mcp.ts agent IDs to canonical CLI IDs (`claude-code` -> `claude`). */
const toCliId = (id: string): CliMcpId => (id === 'claude-code' ? 'claude' : id as CliMcpId);

/* See THIRD_PARTY.md for applicable source credits. */
export const CLI_MCP_TARGETS: readonly CliMcpTarget[] = [
  ...AGENTS.map((agent): CliMcpTarget => {
    const cliId = toCliId(agent.id);
    const format: CliMcpFormat = !agent.json ? 'toml' : cliId === 'opencode' ? 'opencode' : cliId === 'gemini' ? 'jsonc' : 'json';
    const files = (env: CliMcpEnv): string[] => {
      if (cliId === 'grok' && set(env.GROK_HOME)) return [path.join(set(env.GROK_HOME)!, 'config.toml')];
      if (cliId === 'pi' && set(env.PI_CODING_AGENT_DIR)) return [path.join(set(env.PI_CODING_AGENT_DIR)!, 'mcp.json')];
      if (cliId === 'antigravity') return [...agent.files(env), homeOf(env, '.gemini', 'antigravity', 'mcp_config.json')];
      return agent.files(env);
    };
    return {
      cliId,
      label: agent.label,
      writable: true,
      format,
      commands: agent.commands,
      ...(agent.folder ? {folder: agent.folder} : {}),
      files,
    };
  }),
  {
    cliId: 't3',
    label: 'T3 Code',
    writable: false,
    format: 't3',
    commands: [],
    folder: env => set(env.T3_HOME) ?? homeOf(env, '.t3'),
    files: env => [path.join(set(env.T3_HOME) ?? homeOf(env, '.t3'), 'userdata', 'settings.json')],
  },
];

export function tildePath(file: string, home: string): string {
  return file === home ? '~' : file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

/** Normalize an HTTP MCP URL for duplicate comparison (origin + pathname without trailing slash). */
function normalizedUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    return `${url.origin.toLowerCase()}${pathname}`;
  } catch {
    return raw.trim().replace(/\/+$/, '');
  }
}

/** Normalize a stdio command + args signature for duplicate comparison. */
function normalizedCommand(command: string | undefined, args: readonly string[] | undefined): string | undefined {
  if (!command) return undefined;
  return JSON.stringify([path.basename(command.trim()), ...(args ?? []).map(a => a.trim())]);
}

function isAuxEntry(name: string, server: {command?: string; args?: string[]}): boolean {
  if (name === 'aux' && server.command && isAux({command: server.command, args: server.args ?? []})) return true;
  if (server.command && isAux({command: server.command, args: server.args ?? []})) return true;
  return false;
}

function parseStandardEntry(name: string, raw: unknown): DiscoveredServerFull | undefined {
  if (!isObj(raw)) return undefined;
  if (raw.disabled === true || raw.enabled === false) return undefined;
  const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim()
    : typeof raw.serverUrl === 'string' && raw.serverUrl.trim() ? raw.serverUrl.trim()
    : typeof raw.httpUrl === 'string' && raw.httpUrl.trim() ? raw.httpUrl.trim()
    : undefined;
  if (url) {
    const headers = {...stringRecord(raw.headers), ...stringRecord(raw.http_headers)};
    if (typeof raw.bearer_token_env_var === 'string' && raw.bearer_token_env_var.trim() && !headers.Authorization) {
      headers.Authorization = `Bearer \${${raw.bearer_token_env_var.trim()}}`;
    }
    return {
      name,
      normalizedName: normalizeMcpServerName(name),
      transport: 'streamable-http',
      url,
      headers,
    };
  }
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined;
  if (!command) return undefined;
  const args = stringArray(raw.args);
  if (isAuxEntry(name, {command, args})) return undefined;
  const env = {...stringRecord(raw.env), ...stringRecord(raw.environment)};
  return {
    name,
    normalizedName: normalizeMcpServerName(name),
    transport: 'stdio',
    command,
    args,
    env,
  };
}

function parseOpenCodeEntries(parsed: unknown, envVars: Record<string, string | undefined>): DiscoveredServerFull[] {
  if (!isObj(parsed) || !isObj(parsed.mcp)) return [];
  const rawServers = isObj(parsed.mcp.servers)
    ? parsed.mcp.servers
    : Object.fromEntries(Object.entries(parsed.mcp).filter(([, v]) => isObj(v) && ('type' in v || 'command' in v || 'url' in v)));
  const resolveEnv = (val: string) => val.replace(/\{env:([^}]+)\}/g, (whole, key) => envVars[key] ?? whole);
  const resolveMap = (rec: Record<string, string>) => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, resolveEnv(v)]));
  const out: DiscoveredServerFull[] = [];
  for (const [name, raw] of Object.entries(rawServers)) {
    if (!isObj(raw) || raw.disabled === true || raw.enabled === false) continue;
    if (raw.type === 'remote' || (typeof raw.url === 'string' && raw.url.trim())) {
      const url = typeof raw.url === 'string' ? resolveEnv(raw.url.trim()) : '';
      if (!url) continue;
      out.push({
        name,
        normalizedName: normalizeMcpServerName(name),
        transport: 'streamable-http',
        url,
        headers: resolveMap(stringRecord(raw.headers)),
      });
    } else {
      const parts = Array.isArray(raw.command) ? stringArray(raw.command)
        : typeof raw.command === 'string' ? [raw.command, ...stringArray(raw.args)] : [];
      if (!parts.length) continue;
      const [command, ...args] = parts;
      if (isAuxEntry(name, {command: command!, args})) continue;
      out.push({
        name,
        normalizedName: normalizeMcpServerName(name),
        transport: 'stdio',
        command: command!,
        args,
        env: resolveMap({...stringRecord(raw.environment), ...stringRecord(raw.env)}),
      });
    }
  }
  return out;
}

function parseT3Entries(parsed: unknown): DiscoveredServerFull[] {
  if (!isObj(parsed) || !isObj(parsed.mcpServers)) return [];
  const listToRecord = (list: unknown): Record<string, string> => {
    if (isObj(list)) return stringRecord(list);
    if (!Array.isArray(list)) return {};
    const out: Record<string, string> = {};
    for (const item of list) {
      if (isObj(item) && typeof item.name === 'string' && item.name && typeof item.value === 'string' && item.value) {
        out[item.name] = item.value;
      }
    }
    return out;
  };
  const out: DiscoveredServerFull[] = [];
  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    if (!isObj(raw) || raw.enabled === false) continue;
    const transport = isObj(raw.transport) ? raw.transport : undefined;
    if (!transport) {
      const std = parseStandardEntry(name, raw);
      if (std) out.push(std);
      continue;
    }
    if (transport.type === 'stdio' && typeof transport.command === 'string' && transport.command.trim()) {
      const args = stringArray(transport.args);
      if (isAuxEntry(name, {command: transport.command, args})) continue;
      out.push({
        name,
        normalizedName: normalizeMcpServerName(name),
        transport: 'stdio',
        command: transport.command.trim(),
        args,
        env: listToRecord(transport.env),
      });
    } else if (typeof transport.url === 'string' && transport.url.trim()) {
      out.push({
        name,
        normalizedName: normalizeMcpServerName(name),
        transport: 'streamable-http',
        url: transport.url.trim(),
        headers: listToRecord(transport.headers),
      });
    }
  }
  return out;
}

/** Parse all non-Aux MCP servers from a CLI config file's text. */
export function parseCliMcpConfig(format: CliMcpFormat, text: string, envVars: Record<string, string | undefined> = {}): DiscoveredServerFull[] {
  if (!text.trim()) return [];
  if (format === 'toml') {
    const parsed = parseToml(text) as Record<string, unknown>;
    const servers = isObj(parsed?.mcp_servers) ? parsed.mcp_servers : {};
    const out: DiscoveredServerFull[] = [];
    for (const [name, raw] of Object.entries(servers)) {
      const entry = parseStandardEntry(name, raw);
      if (entry) out.push(entry);
    }
    return out;
  }
  const parsed = parseJsonc(text);
  if (format === 'opencode') return parseOpenCodeEntries(parsed, envVars);
  if (format === 't3') return parseT3Entries(parsed);
  const rawServers = isObj(parsed) && isObj(parsed.mcpServers) ? parsed.mcpServers : {};
  const out: DiscoveredServerFull[] = [];
  for (const [name, raw] of Object.entries(rawServers)) {
    const entry = parseStandardEntry(name, raw);
    if (entry) out.push(entry);
  }
  return out;
}

/** Compare a CLI server against an Aux server to determine if their effective connection config matches. */
export function serversEquivalent(cliServer: DiscoveredServerFull, auxServer: McpServer): boolean {
  if (cliServer.transport !== auxServer.transport) return false;
  if (cliServer.transport === 'stdio' && auxServer.transport === 'stdio') {
    return normalizedCommand(cliServer.command, cliServer.args) === normalizedCommand(auxServer.command, auxServer.args);
  }
  if (cliServer.transport === 'streamable-http' && auxServer.transport === 'streamable-http') {
    return normalizedUrl(cliServer.url) === normalizedUrl(auxServer.url);
  }
  return false;
}

/** Convert an internal discovered server to an Aux McpServer config object. */
export function discoveredToAuxServer(entry: DiscoveredServerFull, enabled = true): McpServer {
  if (entry.transport === 'stdio') {
    return {
      enabled,
      transport: 'stdio',
      command: entry.command ?? '',
      args: entry.args ?? [],
      env: entry.env ?? {},
    };
  }
  const headers = entry.headers ?? {};
  return {
    enabled,
    transport: 'streamable-http',
    url: entry.url ?? '',
    auth: Object.keys(headers).length ? {type: 'headers', headers} : {type: 'auto'},
  };
}

/** Redact secret env/header values before returning discovery data over tRPC. */
export function redactDiscoveredServer(
  entry: DiscoveredServerFull,
  auxServers: Record<string, McpServer>,
): DiscoveredServerPublic {
  const byName = auxServers[entry.normalizedName] ? entry.normalizedName
    : auxServers[entry.name] ? entry.name : undefined;
  const byTarget = !byName ? Object.entries(auxServers).find(([, aux]) => serversEquivalent(entry, aux))?.[0] : undefined;
  const matchedName = byName ?? byTarget;
  let status: 'new' | 'synced' | 'conflict' = 'new';
  let conflictReason: string | undefined;
  if (matchedName) {
    const aux = auxServers[matchedName]!;
    if (serversEquivalent(entry, aux)) {
      status = 'synced';
    } else {
      status = 'conflict';
      conflictReason = aux.transport !== entry.transport
        ? `Aux uses ${aux.transport}, while this CLI uses ${entry.transport}.`
        : entry.transport === 'stdio'
          ? 'Command or arguments differ from Aux.'
          : 'Endpoint URL differs from Aux.';
    }
  }
  return {
    name: entry.name,
    normalizedName: entry.normalizedName,
    transport: entry.transport,
    ...(entry.command ? {command: entry.command} : {}),
    ...(entry.args?.length ? {args: entry.args} : {}),
    envKeys: Object.keys(entry.env ?? {}).sort(),
    ...(entry.url ? {url: entry.url} : {}),
    headerKeys: Object.keys(entry.headers ?? {}).sort(),
    status,
    ...(matchedName ? {auxName: matchedName} : {}),
    ...(conflictReason ? {conflictReason} : {}),
  };
}

/** Detect duplicates between Aux's enabled MCP servers and one or more CLI configs. */
export function detectCliDuplicates(
  auxServers: Record<string, McpServer>,
  cliResults: readonly {cliId: CliMcpId; label: string; configPath: string; servers: readonly DiscoveredServerFull[]}[],
): {
  byAuxName: Map<string, CliDuplicateSource[]>;
  duplicates: CliDuplicateSummary[];
} {
  const byAuxName = new Map<string, CliDuplicateSource[]>();
  const duplicates: CliDuplicateSummary[] = [];
  for (const [auxName, auxServer] of Object.entries(auxServers)) {
    if (!auxServer?.enabled) continue;
    const auxNorm = normalizeMcpServerName(auxName).toLowerCase();
    const auxUrl = auxServer.transport === 'streamable-http' ? normalizedUrl(auxServer.url) : undefined;
    const auxCmd = auxServer.transport === 'stdio' ? normalizedCommand(auxServer.command, auxServer.args) : undefined;
    for (const cli of cliResults) {
      for (const cliServer of cli.servers) {
        let matchBy: 'name' | 'command' | 'url' | undefined;
        if (cliServer.normalizedName.toLowerCase() === auxNorm || cliServer.name.toLowerCase() === auxName.toLowerCase()) {
          matchBy = 'name';
        } else if (auxUrl && cliServer.transport === 'streamable-http' && normalizedUrl(cliServer.url) === auxUrl) {
          matchBy = 'url';
        } else if (auxCmd && cliServer.transport === 'stdio' && normalizedCommand(cliServer.command, cliServer.args) === auxCmd) {
          matchBy = 'command';
        }
        if (!matchBy) continue;
        const source: CliDuplicateSource = {
          cliId: cli.cliId,
          label: cli.label,
          configPath: cli.configPath,
          serverName: cliServer.name,
          matchBy,
        };
        const list = byAuxName.get(auxName) ?? [];
        list.push(source);
        byAuxName.set(auxName, list);
        duplicates.push({
          name: auxName,
          cliId: cli.cliId,
          label: cli.label,
          configPath: cli.configPath,
          cliServerName: cliServer.name,
          matchBy,
        });
      }
    }
  }
  return {byAuxName, duplicates};
}

// ── TOML serialization for Codex & Grok [mcp_servers.<name>] ──────────────────────────

const tomlKey = (key: string) => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
const tomlStr = (val: string) => JSON.stringify(val);

function formatTomlMcpServer(name: string, server: McpServer): string {
  const key = tomlKey(name);
  const lines = [`[mcp_servers.${key}]`];
  if (server.transport === 'stdio') {
    lines.push(`command = ${tomlStr(server.command)}`);
    if (server.args?.length) {
      lines.push(`args = [${server.args.map(tomlStr).join(', ')}]`);
    }
    const envEntries = Object.entries(server.env ?? {}).filter(([, v]) => typeof v === 'string');
    if (envEntries.length) {
      lines.push('');
      lines.push(`[mcp_servers.${key}.env]`);
      for (const [k, v] of envEntries.sort(([a], [b]) => a.localeCompare(b))) {
        lines.push(`${tomlKey(k)} = ${tomlStr(v)}`);
      }
    }
  } else {
    lines.push(`url = ${tomlStr(server.url)}`);
    if (server.auth.type === 'headers') {
      const headerEntries = Object.entries(server.auth.headers ?? {}).filter(([, v]) => typeof v === 'string');
      if (headerEntries.length) {
        lines.push('');
        lines.push(`[mcp_servers.${key}.http_headers]`);
        for (const [k, v] of headerEntries.sort(([a], [b]) => a.localeCompare(b))) {
          lines.push(`${tomlKey(k)} = ${tomlStr(v)}`);
        }
      }
    }
  }
  return lines.join('\n');
}

/** Insert or replace `[mcp_servers.<name>]` (and any `[mcp_servers.<name>.*]` subtables) in a TOML file without disturbing other sections or comments. */
export function upsertTomlMcpServer(text: string, name: string, server: McpServer): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyPat = `(?:${escaped}|"${escaped}"|'${escaped}')`;
  const sectionHeader = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${keyPat}(?:\\s*\\.[^\\]]+)?\\s*\\]\\s*(?:#.*)?$`);
  const anyHeader = /^\s*\[/;
  const lines = text ? text.split(/\r?\n/) : [];
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (anyHeader.test(line)) {
      skipping = sectionHeader.test(line);
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1]!.trim() === '') kept.pop();
  const block = formatTomlMcpServer(name, server);
  return kept.length ? `${kept.join('\n')}\n\n${block}\n` : `${block}\n`;
}

/** Convert an Aux McpServer to the target CLI's JSON representation. */
function auxToCliJsonValue(format: CliMcpFormat, server: McpServer): unknown {
  if (format === 'opencode') {
    if (server.transport === 'stdio') {
      return {
        type: 'local',
        command: [server.command, ...(server.args ?? [])],
        ...(server.env && Object.keys(server.env).length ? {environment: server.env} : {}),
      };
    }
    return {
      type: 'remote',
      url: server.url,
      ...(server.auth.type === 'headers' && Object.keys(server.auth.headers).length ? {headers: server.auth.headers} : {}),
    };
  }
  if (server.transport === 'stdio') {
    return {
      command: server.command,
      args: server.args ?? [],
      ...(server.env && Object.keys(server.env).length ? {env: server.env} : {}),
    };
  }
  return {
    type: 'http',
    url: server.url,
    ...(server.auth.type === 'headers' && Object.keys(server.auth.headers).length ? {headers: server.auth.headers} : {}),
  };
}

async function atomicEditFile(file: string, change: (before: string) => string): Promise<void> {
  const target = existsSync(file) ? realpathSync(file) : file;
  const before = await readFile(target, 'utf8').catch(() => '');
  const after = change(before);
  if (after === before) return;
  await mkdir(path.dirname(target), {recursive: true});
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.aux-sync-${process.pid}-${Date.now()}.tmp`);
  try {
    await writeFile(tmp, after, 'utf8');
    if (existsSync(target)) await chmod(tmp, statSync(target).mode & 0o777);
    await rename(tmp, target);
  } finally {
    await rm(tmp, {force: true});
  }
}

/** Write a single Aux MCP server into a writable CLI config file, preserving comments and unrelated keys. */
export async function writeServerToCli(target: CliMcpTarget, file: string, name: string, server: McpServer): Promise<void> {
  if (!target.writable) throw new Error(`${target.label} config is read-only.`);
  if (target.format === 'toml') {
    await atomicEditFile(file, before => upsertTomlMcpServer(before, name, server));
    return;
  }
  const value = auxToCliJsonValue(target.format, server);
  if (target.format === 'opencode') {
    await atomicEditFile(file, before => {
      const parsed = before.trim() ? parseJsonc(before) : undefined;
      const usesV1 = isObj(parsed) && isObj(parsed.mcp) && !isObj(parsed.mcp.servers)
        && Object.values(parsed.mcp).some(v => isObj(v) && ('type' in v || 'command' in v || 'url' in v));
      const keyPath = usesV1 ? ['mcp', name] : ['mcp', 'servers', name];
      return setJsonc(before, keyPath, value);
    });
    return;
  }
  await atomicEditFile(file, before => setJsonc(before, ['mcpServers', name], value));
}

export interface ReadCliResult {
  target: CliMcpTarget;
  cliId: CliMcpId;
  label: string;
  installed: boolean;
  writable: boolean;
  file: string;
  configPath: string;
  format: CliMcpFormat;
  error?: string;
  servers: DiscoveredServerFull[];
}

/** Scan selected (or all 10 + T3) CLIs on this Mac for configured MCP servers. */
export async function readAllCliMcpServers({
  env = process.env as Record<string, string | undefined>,
  home = env.HOME || homedir(),
  directories = (env.PATH ?? '').split(path.delimiter).filter(Boolean),
  cliIds,
}: {
  env?: Record<string, string | undefined>;
  home?: string;
  directories?: readonly string[];
  cliIds?: readonly string[] | undefined;
} = {}): Promise<ReadCliResult[]> {
  const mcpEnv: CliMcpEnv = {
    HOME: home,
    PATH: directories.join(path.delimiter),
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: env.CODEX_HOME,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    GROK_HOME: env.GROK_HOME,
    PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
    T3_HOME: env.T3_HOME,
  };
  const {resolveCommand} = await import('../provider-cli/detect.mjs') as {resolveCommand(names: readonly string[], dirs: readonly string[]): string | null};
  const wanted = cliIds?.length ? new Set(cliIds.map(id => id === 'claude-code' ? 'claude' : id)) : null;
  const targets = wanted ? CLI_MCP_TARGETS.filter(t => wanted.has(t.cliId)) : CLI_MCP_TARGETS;

  return Promise.all(targets.map(async (target): Promise<ReadCliResult> => {
    const files = target.files(mcpEnv);
    const cliBin = target.commands.length ? resolveCommand(target.commands, directories) : null;
    let chosenFile = files[0]!;
    let chosenText: string | undefined;
    for (const candidate of files) {
      const text = await readFile(candidate, 'utf8').catch(() => undefined);
      if (text !== undefined) {
        chosenFile = candidate;
        chosenText = text;
        break;
      }
    }
    const installed = !!cliBin || (target.folder ? existsSync(target.folder(mcpEnv)) : false) || chosenText !== undefined;
    let servers: DiscoveredServerFull[] = [];
    let error: string | undefined;
    if (chosenText !== undefined) {
      try {
        servers = parseCliMcpConfig(target.format, chosenText, env);
      } catch (err) {
        error = `${tildePath(chosenFile, home)} could not be parsed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return {
      target,
      cliId: target.cliId,
      label: target.label,
      installed,
      writable: target.writable,
      file: chosenFile,
      configPath: tildePath(chosenFile, home),
      format: target.format,
      ...(error ? {error} : {}),
      servers,
    };
  }));
}
