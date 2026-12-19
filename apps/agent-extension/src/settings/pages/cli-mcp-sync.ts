// Settings › Developers and Skills & MCPs › MCPs: MCP servers found in the coding CLIs' own configs, imported into Aux or
// Aux's exported to them (`mcp.discoverCliServers`, `mcp.syncCliServers`).
import {DaemonError} from '../../platform/daemon.ts';
import type {Toast} from '../toasts.ts';
import {t} from '../../strings/t.ts';

export type CliServerStatus = 'new' | 'synced' | 'conflict';
export type CliServer = {name: string; transport: 'stdio' | 'streamable-http'; command?: string; args?: string[]; url?: string; envKeys: string[]; headerKeys: string[]; status: CliServerStatus; auxName?: string; conflictReason?: string};
export type CliConfig = {cliId: string; label: string; installed: boolean; configPath: string; writable: boolean; error?: string; servers: CliServer[]};
export type AuxServer = {name: string; enabled: boolean; transport: string; command?: string; url?: string; presentInClis: string[]};
export type Discovery = {clis: CliConfig[]; auxServers: AuxServer[]; summary: {installedCliCount: number; discoveredCount: number; newCount: number; syncedCount: number; conflictCount: number; duplicateCount: number}};
export type SyncDirection = 'import' | 'export' | 'both';
export type ConflictPolicy = 'skip' | 'overwrite';
export type SyncReply = {
  imported: {cliId: string; serverName: string; auxName?: string}[];
  exported: {cliId: string; serverName: string; configPath?: string}[];
  skipped: {cliId?: string; serverName?: string; reason?: string}[];
  conflicts: {cliId: string; serverName: string; reason?: string}[];
  failed: {cliId?: string; serverName?: string; reason: string}[];
};

/** A daemon from before a procedure answers that it has none on that path; the section then stays out of the page. */
export const isMissingProcedure = (error: unknown): boolean => error instanceof DaemonError && error.code === 'NOT_FOUND' && error.message.startsWith('No procedure found on path');

export const summaryLine = ({summary}: Discovery): string =>
  summary.discoveredCount ? t('{1} discovered · {2} new · {3} conflicts', summary.discoveredCount, summary.newCount, summary.conflictCount) : t('No external CLI MCP servers found.');

/** The CLIs shown: those on this Mac, and any whose config held servers or could not be read. */
export const shownClis = ({clis}: Discovery): CliConfig[] => clis.filter(cli => cli.installed || cli.servers.length > 0 || cli.error !== undefined);

/** A CLI opens by itself when it has something to import or settle. */
export const isOpenAtFirst = (cli: CliConfig): boolean => cli.servers.some(server => server.status !== 'synced');

/** What runs: the transport and its command line or address. */
export const serverLine = (server: CliServer): string => {
  const target = server.transport === 'stdio' ? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ') : server.url ?? '';
  return [server.transport === 'stdio' ? 'stdio' : 'http', target].filter(Boolean).join(' · ');
};

export const statusWord = (server: CliServer): string => (server.status === 'synced' ? t('Synced') : server.status === 'new' ? t('New') : t('Conflict'));

/** What a bulk sync could act on under the chosen policy. */
export const canImport = ({summary}: Discovery, policy: ConflictPolicy): boolean => summary.newCount + (policy === 'overwrite' ? summary.conflictCount : 0) > 0;
export const canExport = (discovery: Discovery): boolean => discovery.auxServers.length > 0 && discovery.clis.some(cli => cli.installed && cli.writable);
export const canExportTo = (cli: CliConfig, discovery: Discovery): boolean => cli.installed && cli.writable && discovery.auxServers.length > 0;

export const syncInput = (direction: SyncDirection, onConflict: ConflictPolicy, more: {cliIds?: string[]; items?: {cliId: string; serverName: string}[]} = {}) => ({direction, onConflict, ...(direction === 'export' ? {} : {enableImported: true}), ...more});
export const importOne = (cli: CliConfig, server: CliServer) => syncInput('import', server.status === 'conflict' ? 'overwrite' : 'skip', {items: [{cliId: cli.cliId, serverName: server.name}]});

/** The toast after a sync: what moved, and what could not, by name. */
export function syncToast(reply: SyncReply): Omit<Toast, 'id'> {
  const moved = reply.imported.length + reply.exported.length;
  const counts = t('Imported {1}, exported {2}', reply.imported.length, reply.exported.length);
  if (reply.failed.length) {
    const description = reply.failed.map(failure => (failure.serverName ? `${failure.serverName}: ${failure.reason}` : failure.reason)).join('\n');
    return moved ? {kind: 'warning', title: counts, description} : {kind: 'error', title: t('Couldn’t sync MCP servers'), description};
  }
  const kept = reply.conflicts.length ? {description: t('{1} conflicts left as they are', reply.conflicts.length)} : {};
  return {kind: 'success', title: moved ? counts : t('Already in sync'), ...kept};
}
