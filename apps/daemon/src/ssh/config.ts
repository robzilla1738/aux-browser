// Saved SSH host profiles, Project-to-SSH bindings, validation, and read-only ~/.ssh/config discovery.
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {FileJsonStoreBackend} from '../data/json-file.ts';

export interface SshHostProfile {
  id: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  defaultPath?: string;
  controlPersistSeconds?: number;
  /** The providers whose key in Aux the person chose to send to this host for its chats' CLIs (host-agents.ts): off
   * until they turn one on, one switch per provider. */
  sendKeys?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SshProjectBinding {
  projectId: string;
  hostId: string;
  remotePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveredSshHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  source: 'ssh-config';
}

export interface SshHostInput {
  id?: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
  defaultPath?: string;
  controlPersistSeconds?: number;
}

interface SshStoreFile {
  version: 1;
  hosts: SshHostProfile[];
  bindings: Record<string, SshProjectBinding>;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const SAFE_SSH_TOKEN = /^[A-Za-z0-9._:@%+-]+$/;
const SAFE_PROXY_JUMP = /^[A-Za-z0-9._:@%,+-]+$/;
const MAX_PERSIST_SECONDS = 86_400;

/** Single-quotes an argument for safe POSIX remote shell evaluation. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) throw new Error('Remote command argument contains a NUL byte.');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A `/bin/sh` script as the remote command line, whatever the host's login shell (sshd hands the line to it: sh, bash,
 * zsh, fish, csh). The script travels as base64, so the line holds nothing any of them quotes or expands differently:
 * fish reads `\'` inside single quotes as an escape, so a POSIX-quoted script there comes apart, and a name from the
 * repository could run as a command. */
export function hostLine(script: string): string {
  if (script.includes('\0')) throw new Error('Remote command contains a NUL byte.');
  return `exec /bin/sh -c 'eval "$(echo ${Buffer.from(script, 'utf8').toString('base64')} | base64 -d)"'`;
}

export function validateSshHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) throw new Error('Enter a valid SSH host or alias.');
  if (trimmed.startsWith('-') || CONTROL_CHARS.test(trimmed) || !SAFE_SSH_TOKEN.test(trimmed)) {
    throw new Error('SSH host contains unsupported characters.');
  }
  return trimmed;
}

export function validateSshUser(user: string | undefined): string | undefined {
  if (user === undefined) return undefined;
  const trimmed = user.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 128 || trimmed.startsWith('-') || CONTROL_CHARS.test(trimmed) || !SAFE_SSH_TOKEN.test(trimmed)) {
    throw new Error('SSH username contains unsupported characters.');
  }
  return trimmed;
}

export function validateSshPort(port: number | undefined): number | undefined {
  if (port === undefined) return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SSH port must be between 1 and 65535.');
  }
  return port;
}

export function validateProxyJump(proxyJump: string | undefined): string | undefined {
  if (proxyJump === undefined) return undefined;
  const trimmed = proxyJump.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 512 || trimmed.startsWith('-') || CONTROL_CHARS.test(trimmed) || !SAFE_PROXY_JUMP.test(trimmed)) {
    throw new Error('ProxyJump contains unsupported characters.');
  }
  return trimmed;
}

export function validateIdentityFile(identityFile: string | undefined): string | undefined {
  if (identityFile === undefined) return undefined;
  const trimmed = identityFile.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 1024 || trimmed.startsWith('-') || CONTROL_CHARS.test(trimmed)) {
    throw new Error('Identity file path is invalid.');
  }
  return trimmed;
}

export function validateRemotePath(remotePath: string): string {
  const trimmed = remotePath.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHARS.test(trimmed)) {
    throw new Error('Enter a valid remote directory path.');
  }
  if (!trimmed.startsWith('/') && trimmed !== '~' && !trimmed.startsWith('~/')) {
    throw new Error('Remote path must start with / or ~/.');
  }
  if (trimmed.split('/').includes('..')) {
    throw new Error('Remote path cannot contain parent traversal ("..").');
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

export function validateRelativeRepoPath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim();
  if (!normalized || normalized.length > 4096 || CONTROL_CHARS.test(normalized) || normalized.startsWith('/')) {
    throw new Error('File path must be relative to the remote repository.');
  }
  const segments = normalized.split('/');
  if (segments.some(part => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error('File path must stay inside the remote repository.');
  }
  return segments.join('/');
}

export function normalizeSshHostInput(input: SshHostInput, existing?: SshHostProfile): SshHostProfile {
  const name = input.name.trim();
  if (!name || name.length > 80 || CONTROL_CHARS.test(name)) {
    throw new Error('Enter a name for this SSH host (80 characters or fewer).');
  }
  const host = validateSshHost(input.host);
  const user = validateSshUser(input.user);
  const port = validateSshPort(input.port);
  const identityFile = validateIdentityFile(input.identityFile);
  const proxyJump = validateProxyJump(input.proxyJump);
  const defaultPath = input.defaultPath?.trim() ? validateRemotePath(input.defaultPath) : undefined;
  const controlPersistSeconds = input.controlPersistSeconds === undefined
    ? existing?.controlPersistSeconds ?? 300
    : Math.max(0, Math.min(MAX_PERSIST_SECONDS, Math.trunc(input.controlPersistSeconds)));
  const now = new Date().toISOString();
  return {
    id: existing?.id ?? (input.id?.trim() || randomUUID()),
    name,
    host,
    ...(user ? {user} : {}),
    ...(port ? {port} : {}),
    ...(identityFile ? {identityFile} : {}),
    ...(proxyJump ? {proxyJump} : {}),
    ...(defaultPath ? {defaultPath} : {}),
    controlPersistSeconds,
    ...(existing?.sendKeys?.length ? {sendKeys: existing.sendKeys} : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/** Read-only parser for ~/.ssh/config extracting concrete host aliases (wildcards/negations skipped). */
export function parseSshConfig(text: string): DiscoveredSshHost[] {
  const hosts: DiscoveredSshHost[] = [];
  let active: DiscoveredSshHost[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const rawValue = match[2]!.trim().replace(/^"(.*)"$/, '$1');
    if (key === 'host') {
      const patterns = rawValue.split(/\s+/).filter(Boolean);
      active = [];
      for (const pattern of patterns) {
        if (pattern.includes('*') || pattern.includes('?') || pattern.startsWith('!')) continue;
        if (pattern.startsWith('-') || !SAFE_SSH_TOKEN.test(pattern)) continue;
        const entry: DiscoveredSshHost = {alias: pattern, source: 'ssh-config'};
        hosts.push(entry);
        active.push(entry);
      }
      continue;
    }
    if (key === 'match') {
      active = [];
      continue;
    }
    for (const entry of active) {
      if (key === 'hostname' && !entry.hostName && SAFE_SSH_TOKEN.test(rawValue) && !rawValue.startsWith('-')) {
        entry.hostName = rawValue;
      } else if (key === 'user' && !entry.user && SAFE_SSH_TOKEN.test(rawValue) && !rawValue.startsWith('-')) {
        entry.user = rawValue;
      } else if (key === 'port' && entry.port === undefined) {
        const parsed = Number(rawValue);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) entry.port = parsed;
      } else if (key === 'identityfile' && !entry.identityFile && !CONTROL_CHARS.test(rawValue)) {
        entry.identityFile = rawValue;
      } else if (key === 'proxyjump' && !entry.proxyJump && SAFE_PROXY_JUMP.test(rawValue) && !rawValue.startsWith('-')) {
        entry.proxyJump = rawValue;
      }
    }
  }
  const seen = new Set<string>();
  return hosts.filter(item => {
    const key = item.alias.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function discoverSshConfigHosts(configPath = path.join(homedir(), '.ssh', 'config')): DiscoveredSshHost[] {
  try {
    return parseSshConfig(readFileSync(configPath, 'utf8'));
  } catch {
    return [];
  }
}

export function createSshHostStore(filePath: string, write?: <R>(work: () => R) => R) {
  const store = new FileJsonStoreBackend<SshStoreFile>(
    filePath,
    {version: 1, hosts: [], bindings: {}},
    write ? {write} : {},
  );
  return {
    list(): SshHostProfile[] {
      return store.read().hosts;
    },
    get(hostId: string): SshHostProfile | undefined {
      return store.read().hosts.find(host => host.id === hostId);
    },
    save(input: SshHostInput): SshHostProfile {
      return store.withLock(raw => {
        const index = input.id ? raw.hosts.findIndex(host => host.id === input.id) : -1;
        const existing = index >= 0 ? raw.hosts[index] : undefined;
        const saved = normalizeSshHostInput(input, existing);
        const hosts = index >= 0
          ? raw.hosts.map((host, i) => (i === index ? saved : host))
          : [...raw.hosts, saved];
        return {result: saved, next: {...raw, hosts}};
      });
    },
    /** Turns sending a provider's key to the host on or off. The connection's settings are unchanged, so its
     * `updatedAt` is too (a Project's workspace is kept while those are the same). */
    setSendKey(hostId: string, provider: string, on: boolean): SshHostProfile {
      return store.withLock(raw => {
        const host = raw.hosts.find(each => each.id === hostId);
        if (!host) throw new Error('Saved SSH host not found.');
        const rest = (host.sendKeys ?? []).filter(each => each !== provider), sendKeys = on ? [...rest, provider] : rest;
        const {sendKeys: _old, ...plain} = host, saved: SshHostProfile = sendKeys.length ? {...plain, sendKeys} : plain;
        return {result: saved, next: {...raw, hosts: raw.hosts.map(each => (each.id === hostId ? saved : each))}};
      });
    },
    remove(hostId: string): boolean {
      return store.withLock(raw => {
        const hosts = raw.hosts.filter(host => host.id !== hostId);
        if (hosts.length === raw.hosts.length) return {result: false};
        const bindings: Record<string, SshProjectBinding> = {};
        for (const [projectId, binding] of Object.entries(raw.bindings)) {
          if (binding.hostId !== hostId) bindings[projectId] = binding;
        }
        return {result: true, next: {...raw, hosts, bindings}};
      });
    },
    listBindings(): Record<string, SshProjectBinding> {
      return store.read().bindings;
    },
    getBinding(projectId: string): SshProjectBinding | undefined {
      return store.read().bindings[projectId];
    },
    bindProject(projectId: string, hostId: string, remotePath: string): SshProjectBinding {
      const normalizedPath = validateRemotePath(remotePath);
      return store.withLock(raw => {
        if (!raw.hosts.some(host => host.id === hostId)) {
          throw new Error('Saved SSH host not found.');
        }
        const now = new Date().toISOString();
        const existing = raw.bindings[projectId];
        const binding: SshProjectBinding = {
          projectId,
          hostId,
          remotePath: normalizedPath,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        return {result: binding, next: {...raw, bindings: {...raw.bindings, [projectId]: binding}}};
      });
    },
    unbindProject(projectId: string): boolean {
      return store.withLock(raw => {
        if (!Object.hasOwn(raw.bindings, projectId)) return {result: false};
        const bindings = {...raw.bindings};
        delete bindings[projectId];
        return {result: true, next: {...raw, bindings}};
      });
    },
  };
}

export type SshHostStore = ReturnType<typeof createSshHostStore>;
