import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {REPO} from './helpers.mjs';

const {z} = await import('zod');
const bridge = await import(new URL('../src/browser/bridge.ts', import.meta.url).href);
const {organizationSchemas} = await import(path.join(REPO, 'vendor/aux-daemon/bridge/organization.mjs'));
const recorded = JSON.parse(readFileSync(new URL('../src/browser/bridge-schemas.json', import.meta.url), 'utf8')).commands;

const worker = path.join(REPO, 'apps/agent-extension/src/worker');
const handled = new Set(['commands.ts', 'native.ts', 'main.ts'].flatMap(file => [...readFileSync(path.join(worker, file), 'utf8').matchAll(/^\s+(?:async )?'(Aux\.[A-Za-z.]+)'(?:\(|:)/gm)].map(match => match[1])));
// Only inside a chat's browser task (tasks.ts and the bound path): wrapped, never checked against a union.
const BOUND_ONLY = new Set(['Aux.deskNote', 'Aux.liveTab', 'Aux.readPick', 'Aux.uiLanguage', 'Aux.fetchCookies', 'Aux.waitBoundDownload', 'Aux.getBrowserActionContext', 'Aux.runBoundBrowserAction',
  'Aux.debuggerAttach', 'Aux.debuggerDispatch', 'Aux.debuggerDetach', 'Aux.debuggerCloseTask']);

/** The methods a union names: the recorded ones (literals in its JSON Schema) and the seven bridgeCommands adds. */
function named(name) {
  const organization = organizationSchemas(z), added = ['setFirstRestoreStatusRequestSchema', 'getOrganizationSyncStateRequestSchema', 'applyRemoteOrganizationRequestSchema', 'memorySpaceRequestSchema', 'browserSettingRequestSchema']
    .map(key => organization[key].shape.method.value).concat(['Aux.agentCursor', 'Aux.audioBrainSeek']);
  return new Set([...JSON.stringify(recorded[name]).matchAll(/"const":"(Aux\.[A-Za-z.]+)"/g)].map(match => match[1]).concat(added));
}

test('every command the worker answers outside a chat\'s task is named by the daemon\'s command union', () => {
  assert.ok(handled.size > 20, `the worker's handlers were read (${handled.size})`);
  const union = named('requestSchema'), missing = [...handled].filter(method => !BOUND_ONLY.has(method) && !union.has(method)).sort();
  assert.deepEqual(missing, [], 'add each to bridgeCommands (bridge.ts), with its schema');
});

test('the window resolver keeps the Space and window across bridge validation and ignores unverified replies', async () => {
  const {spaceWindow} = await import('../src/browser/cli-binding.ts');
  const schemas = bridge.bridgeCommands(z, organizationSchemas(z));
  let spaceId = 'office';
  const resolve = spaceWindow({
    listConnectedProfiles: () => [{profileId: 'shared'}],
    runCommand: async command => {
      for (const name of ['extensionRequestSchema', 'requestSchema', 'resolveBindingWindowRequestSchema']) {
        assert.deepEqual(schemas[name].parse(command).params, {spaceId: 'office', preferredWindowId: 8});
      }
      return {status: 'ok', spaceId, windowId: 12, anchorTargetId: 'new'};
    },
  });
  assert.deepEqual(await resolve(0, 'shared', 'office', 8), {windowId: 12, anchorTargetId: 'new'});
  for (spaceId of ['personal', undefined]) assert.equal(await resolve(0, 'shared', 'office', 8), undefined);
});

test('the bound route preserves the Space and Slipstream selection across a one-shot browser action', async () => {
  const {runOwnedBrowserAction} = await import('../src/browser/bound-actions.ts');
  const commands = bridge.bridgeCommands(z, organizationSchemas(z));
  const route = {accountId: 0, profileId: 'shared', browserMode: 'default'};
  const list = {method: 'Aux.listTabs', params: {accountId: 0, liveSelection: true}};
  const tab = {method: 'Aux.liveTab', params: {action: 'nextTab', activeTabId: 19}};
  for (const name of ['extensionRequestSchema', 'requestSchema', 'listTabsRequestSchema']) assert.deepEqual(commands[name].parse(list), list);
  const send = async (envelope, target) => {
    if (envelope.method === 'Aux.getBrowserActionContext') return {...route, windowId: null};
    assert.equal(envelope.method, 'Aux.runBoundBrowserAction');
    assert.equal(envelope.params.context.windowId, target.windowId ?? null);
    return JSON.parse(JSON.stringify(envelope.params.command));
  };
  for (const command of [list, {method: 'Aux.resolveBindingWindow', params: {spaceId: 'office', preferredWindowId: 8}}]) {
    assert.deepEqual(await runOwnedBrowserAction(null, command, route, send), command);
  }
  await assert.rejects(runOwnedBrowserAction(null, tab, route, send), {code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});
  assert.deepEqual(await runOwnedBrowserAction(null, tab, {...route, windowId: 8}, send), tab);
});

test('the widened union accepts each of the four the recorded contract missed, and still refuses an unknown command', () => {
  const commands = bridge.bridgeCommands(z, organizationSchemas(z));
  for (const command of [{method: 'Aux.memorySpace', params: {}}, {method: 'Aux.getOrganizationSyncState', params: {}},
    {method: 'Aux.setFirstRestoreStatus', params: {active: false, status: 'none'}}, {method: 'Aux.applyRemoteOrganization', params: {baseExportRevision: 0, operationId: 'o1', ops: []}},
    {method: 'Aux.applyRemoteOrganization', params: {baseExportRevision: 0, operationId: 'o2', ops: [], scope: 'local'}},
    {method: 'Aux.applyRemoteOrganization', params: {baseExportRevision: 0, operationId: 'o3', ops: [], scope: 'sync'}},
    {method: 'Aux.browserSetting', params: {api: 'preferences', method: 'setConfirmToQuitEnabled', args: [true]}},
    {method: 'Aux.agentCursor', params: {targetId: 'target-1', kind: 'click', x: 120, y: 240, button: 'left', clickCount: 1, animate: true}},
    {method: 'Aux.audioBrainSeek', params: {tabId: 7, seconds: 42.5, play: true}}])
    for (const name of ['extensionRequestSchema', 'requestSchema']) assert.ok(commands[name].safeParse(command).success, `${name}: ${command.method}`);
  assert.equal(commands.extensionRequestSchema.safeParse({method: 'Aux.audioBrainSeek', params: {tabId: 7.5, seconds: 1}}).success, false);
  assert.equal(commands.extensionRequestSchema.safeParse({method: 'Aux.agentCursor', params: {targetId: 'target-1', kind: 'invalid'}}).success, false);
  assert.equal(commands.extensionRequestSchema.safeParse({method: 'Aux.applyRemoteOrganization', params: {baseExportRevision: 0, operationId: 'o4', ops: [], scope: 'invalid'}}).success, false);
  assert.equal(commands.extensionRequestSchema.safeParse({method: 'Aux.notACommand', params: {}}).success, false);
  for (const command of [
    {method: 'Aux.createAgentTab', params: {url: 'https://example.com/', groupTitle: 'Grok Build tabs'}},
    {method: 'Aux.ensureTabInAiTabsGroup', params: {targetId: 't1', groupTitle: 'Grok Build tabs'}},
    {method: 'Aux.clearAiTabsGroup', params: {keepTargetIds: ['t1'], groupTitle: 'Grok Build tabs'}},
  ]) {
    for (const name of ['extensionRequestSchema', 'requestSchema']) {
      const parsed = commands[name].safeParse(command);
      assert.ok(parsed.success, `${name}: ${command.method}`);
      assert.equal(parsed.data.params.groupTitle, 'Grok Build tabs', `${name}: preserves groupTitle on ${command.method}`);
    }
  }
});
