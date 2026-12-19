import {AsyncLocalStorage} from 'node:async_hooks';
import {z} from 'zod';
import {selectionBrowser, selectionTabs} from '../selection-tabs.ts';
import {Agent} from '@earendil-works/pi-agent-core';
import {validateToolArguments} from '@earendil-works/pi-ai';
import {createLassoNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createPermissions, hasPermission} from '../engine/permissions.ts';
import {createOverlayMessages, overlayAnswer, type Entry, type Selection} from '../lasso.ts';
import {lassoPrompt} from '../prompts/index.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {modelManagers, quickModel} from './models.ts';

export const NEEDS_BINDINGS = true;
export const LASSO_ERROR_PREFIX = '__AUX_LASSO_ERROR__:', NO_FAST_MODEL = 'No fast model is available.';

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const request = new AsyncLocalStorage<number>(), managers = await modelManagers(daemon, bindings);
  const permissions = createPermissions({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome});
  // D20: the account's network permission (a lasso has no chat, so the account's access mode and rules); `ask` is refused.
  const permit = (accountId: number) => (url: string) => hasPermission(permissions.resolvePermission({accountRoot: daemon.data.paths.accountTaskRoot(accountId), permissionMode: 'guard',
    accountPermission: bindings.settings(accountId).get('permission') as never}), {type: 'network', url}) === 'allow';
  const lasso = {
    extensionOnlyProcedure: core.extensionOnlyProcedure.use(({ctx, next}) => request.run((ctx as {accountId: number}).accountId, next)),
    inputSchema: (bindings.schema('lassoTransformInputSchema') as z.ZodObject).extend({browser: selectionBrowser.optional()}),
    tools(accountId: number, browser?: z.infer<typeof selectionBrowser>) {
      if (!browser || browser.accountId !== accountId) return [];
      const settings = bindings.settings(accountId);
      if (settings.get('defaultPermissionMode') === 'read-only') return [];
      const route = {accountId, profileId: browser.profileId, browserMode: browser.browserMode};
      return [selectionTabs(browser, async (method, input) =>
        await daemon.bridge.runCommand({method: 'Aux.callExtensionMV3Api', params: {method, args: [input]}}, route as never) as {id?: number; windowId?: number},
      url => {
        const mode = settings.get('defaultPermissionMode');
        if (mode === 'full-access') return true;
        if (mode === 'read-only') return false;
        const policy = permissions.resolvePermission({accountRoot: daemon.data.paths.accountTaskRoot(accountId), permissionMode: 'guard',
          accountPermission: settings.get('permission') as never, sessionPermission: {}});
        return hasPermission(policy, {type: 'browser', action: 'modify', url}) === 'allow';
      })];
    },
    // The account's fast model where it has one of the known ones; else its default model, as Tidy Tabs and download
    // names fall back (models/quick-model.ts): any provider can run a lasso.
    resolveDefaultOverlayModel: async (accountId: number) => {
      const selection = await managers(accountId).resolveByCategory('fast') ?? await quickModel(daemon, bindings, accountId, {override: false});
      if (!selection) throw Error(NO_FAST_MODEL);
      return selection;
    },
    models: (accountId: number) => managers(accountId),
    modelRuntime: {streamSimple: (...args: Parameters<ReturnType<typeof managers>['streamSimple']>) => managers(request.getStore() ?? 0).streamSimple(...args)},
    Agent,
    validateToolArguments,
    logModel: ({provider, id, api}: {provider: string; id: string; api: string}) => daemon.logger.info('[Lasso] overlay model', {provider, modelId: id, api}),
    createTextStreamResponse: (stream: ReadableStream, framed: boolean) => new Response(stream, {headers: {'content-type': framed ? 'application/x-ndjson' : 'text/plain; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive'}}),
    createOverlaySystemPrompt: (selection: Selection | undefined) => lassoPrompt({kind: selection?.selectionKind === 'region' ? 'region' : 'text'}),
    createOverlayMessages: (selection: Selection, messages: Entry[]) => {
      const accountId = request.getStore();
      return createOverlayMessages(selection, messages, accountId === undefined ? {} : {permit: permit(accountId)});
    },
    getAssistantTextContent: overlayAnswer,
    streamErrorPrefix: LASSO_ERROR_PREFIX,
  };
  return createLassoNamespace({lasso} as never) as ProcedureRecord;
}
