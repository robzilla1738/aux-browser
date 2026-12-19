// Which browser window a CLI chat works in: Aux's bridge/binding.mjs over the live bridge. Made once per daemon; the
// `cli` namespace and `sessions.create` (a chat the native `aux` command starts) share it.
import {z} from 'zod';
import {createBridgeBinding} from '../aux-modules.ts';
import type {Daemon} from '../daemon.ts';
import {BRIDGE_CONNECTION_REPLACED_MESSAGE, BROWSER_BINDING_REQUIRED_MESSAGE, CliBrowserBindingError, commands, RESOLVE_BINDING_UNSUPPORTED_MESSAGE, selectBindingWindow} from './bridge.ts';

export interface CliBinding {
  listCliBrowserProfiles(accountId: number): {profileId: string; label: string; connected: boolean}[];
  resolveCliBrowserBinding(accountId: number, requested?: string): Promise<{profileId: string; browserMode: 'default'; windowId: number; anchorTargetId?: string}>;
  isCliSession(session: {trigger?: unknown; title?: string; ephemeral?: boolean; incognito?: boolean}): boolean;
}

const made = new WeakMap<Daemon, CliBinding>();
export function cliBinding(daemon: Daemon): CliBinding {
  let binding = made.get(daemon);
  if (binding) return binding;
  // The windows API's answers, for an extension from before `Aux.resolveBindingWindow` (not recorded: the fields bridge/binding.mjs reads).
  const legacyWindowSchema = z.object({id: z.number().int(), type: z.string(), focused: z.boolean().optional(), tabs: z.array(z.unknown()).default([])});
  binding = createBridgeBinding({logger: daemon.logger, bridge: {
    AccountRegistry: daemon.data.accounts, CliBrowserBindingError, BROWSER_BINDING_REQUIRED_MESSAGE, BRIDGE_CONNECTION_REPLACED_MESSAGE, RESOLVE_BINDING_UNSUPPORTED_MESSAGE,
    selectBindingWindow, commands, legacyWindowSchema, legacyLastFocusedWindowSchema: z.object({id: z.number().int()}),
    globalExtensionBridge: {listConnectedProfiles: daemon.bridge.listConnectedProfiles, sendCommandToExtension: (command: {method: string}, route: object) => daemon.bridge.runCommand(command, route)},
  }}) as CliBinding;
  made.set(daemon, binding);
  return binding;
}

type WindowBridge = Pick<Daemon['bridge'], 'listConnectedProfiles' | 'runCommand'>;
/** Whether a normal window with this id is open in the profile (D29): its own extension's `chrome.windows.getAll`, which sees
 * only that profile's windows; undefined when it can't say. A profile that isn't connected (a Space not loaded) isn't waited
 * for (the bridge would wait 8 s for it), and the answer is given 3 s. */
export const profileWindowOpen = (bridge: WindowBridge) => async (accountId: number, profileId: string, windowId: number): Promise<boolean | undefined> => {
  if (!bridge.listConnectedProfiles(accountId, 'default').some(connected => connected.profileId === profileId)) return undefined;
  const windows = await bridge.runCommand({method: 'Aux.callExtensionMV3Api', params: {method: 'chrome.windows.getAll', args: [{}]}},
    {accountId, profileId, browserMode: 'default', timeoutMs: 3000} as never).catch(() => undefined);
  return Array.isArray(windows) ? windows.some((window: {id?: unknown; type?: unknown} | null) => window?.id === windowId && window.type === 'normal') : undefined;
};

/** Resolve a restored chat or scheduled run in the named Space only. Older
 * workers may return a window without proving its Space, so never adopt it. */
export const spaceWindow = (bridge: WindowBridge) => async (accountId: number, profileId: string, spaceId: string, preferredWindowId?: number) => {
  if (!bridge.listConnectedProfiles(accountId, 'default').some(profile => profile.profileId === profileId)) return;
  const answer = await bridge.runCommand({method: 'Aux.resolveBindingWindow', params: {spaceId, preferredWindowId}},
    {accountId, profileId, browserMode: 'default'}, {timeoutMs: 3000});
  const reply = z.object({status: z.literal('ok'), spaceId: z.literal(spaceId), windowId: z.number().int(), anchorTargetId: z.string().min(1).optional()}).safeParse(answer);
  if (!reply.success) return;
  const {windowId, anchorTargetId} = reply.data;
  return {windowId, ...anchorTargetId ? {anchorTargetId} : {}};
};
