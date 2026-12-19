// Coding CLI MCP servers: the summary, what each bulk action can do, the per-server import and the toast after a sync.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DaemonError} from '../../platform/daemon.ts';
import {canExport, canExportTo, canImport, importOne, isMissingProcedure, isOpenAtFirst, serverLine, shownClis, statusWord, summaryLine, syncInput, syncToast, type CliConfig, type CliServer, type Discovery} from './cli-mcp-sync.ts';

const server = (more: Partial<CliServer> = {}): CliServer => ({name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@mcp/github'], envKeys: [], headerKeys: [], status: 'new', ...more});
const cli = (more: Partial<CliConfig> = {}): CliConfig => ({cliId: 'codex', label: 'Codex', installed: true, configPath: '~/.codex/config.toml', writable: true, servers: [server()], ...more});
const discovery = (more: Partial<Discovery> = {}): Discovery => ({clis: [cli()], auxServers: [], summary: {installedCliCount: 1, discoveredCount: 1, newCount: 1, syncedCount: 0, conflictCount: 0, duplicateCount: 0}, ...more});

test('an older daemon is told apart from a failure', () => {
  assert.equal(isMissingProcedure(new DaemonError('No procedure found on path "mcp.discoverCliServers"', 404, 'NOT_FOUND')), true);
  assert.equal(isMissingProcedure(new DaemonError('No such server', 404, 'NOT_FOUND')), false);
  assert.equal(isMissingProcedure(new Error('No procedure found on path')), false);
});

test('the summary, the CLIs shown and which open by themselves', () => {
  assert.equal(summaryLine(discovery({summary: {installedCliCount: 3, discoveredCount: 5, newCount: 2, syncedCount: 2, conflictCount: 1, duplicateCount: 2}})), '5 discovered · 2 new · 1 conflicts');
  assert.equal(summaryLine(discovery({summary: {installedCliCount: 0, discoveredCount: 0, newCount: 0, syncedCount: 0, conflictCount: 0, duplicateCount: 0}})), 'No external CLI MCP servers found.');
  const absent = cli({cliId: 'grok', installed: false, servers: []});
  assert.deepEqual(shownClis(discovery({clis: [cli(), absent, cli({cliId: 'pi', installed: false, servers: [], error: 'unreadable'})]})).map(each => each.cliId), ['codex', 'pi']);
  assert.deepEqual([isOpenAtFirst(cli()), isOpenAtFirst(cli({servers: [server({status: 'synced'})]})), isOpenAtFirst(cli({servers: []}))], [true, false, false]);
});

test('a server’s line and status', () => {
  assert.equal(serverLine(server()), 'stdio · npx -y @mcp/github');
  assert.equal(serverLine(server({transport: 'streamable-http', command: undefined, url: 'https://mcp.example.com'})), 'http · https://mcp.example.com');
  assert.deepEqual([statusWord(server()), statusWord(server({status: 'synced'})), statusWord(server({status: 'conflict', conflictReason: 'differs'}))], ['New', 'Synced', 'Conflict']);
});

test('bulk actions act only where there is something to move', () => {
  const conflicted = discovery({summary: {installedCliCount: 1, discoveredCount: 1, newCount: 0, syncedCount: 0, conflictCount: 1, duplicateCount: 0}});
  assert.deepEqual([canImport(conflicted, 'skip'), canImport(conflicted, 'overwrite'), canImport(discovery(), 'skip')], [false, true, true]);
  const aux = [{name: 'aux', enabled: true, transport: 'stdio', presentInClis: []}];
  assert.deepEqual([canExport(discovery()), canExport(discovery({auxServers: aux})), canExport(discovery({auxServers: aux, clis: [cli({writable: false})]}))], [false, true, false]);
  assert.equal(canExportTo(cli(), discovery({auxServers: aux})), true);
});

test('the sync inputs: imports turn their servers on, a conflict’s import overwrites it', () => {
  assert.deepEqual(syncInput('export', 'skip', {cliIds: ['codex']}), {direction: 'export', onConflict: 'skip', cliIds: ['codex']});
  assert.deepEqual(syncInput('both', 'overwrite'), {direction: 'both', onConflict: 'overwrite', enableImported: true});
  assert.deepEqual(importOne(cli(), server({status: 'conflict'})), {direction: 'import', onConflict: 'overwrite', enableImported: true, items: [{cliId: 'codex', serverName: 'github'}]});
  assert.equal(importOne(cli(), server()).onConflict, 'skip');
});

test('the toast says what moved and what failed, by name', () => {
  const none = {imported: [], exported: [], skipped: [], conflicts: [], failed: []};
  assert.deepEqual(syncToast({...none, imported: [{cliId: 'codex', serverName: 'a'}], exported: [{cliId: 'cursor', serverName: 'b'}, {cliId: 'pi', serverName: 'b'}]}), {kind: 'success', title: 'Imported 1, exported 2'});
  assert.deepEqual(syncToast({...none, conflicts: [{cliId: 'codex', serverName: 'a'}]}), {kind: 'success', title: 'Already in sync', description: '1 conflicts left as they are'});
  assert.deepEqual(syncToast({...none, imported: [{cliId: 'codex', serverName: 'a'}], failed: [{serverName: 'b', reason: 'EACCES'}]}), {kind: 'warning', title: 'Imported 1, exported 0', description: 'b: EACCES'});
  assert.deepEqual(syncToast({...none, failed: [{reason: 'locked'}]}), {kind: 'error', title: 'Couldn’t sync MCP servers', description: 'locked'});
});
