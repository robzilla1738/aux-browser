import {offersCommand, type Experiments} from '../platform/experiments.ts';

export type Mode = 'tabs' | 'new-tab' | 'navigate' | 'commands';

export type Command = {id: string; commandId: number; title: string; enabled: boolean; shortcut?: string};
export type Space = {id: string; title: string; order: string; glyphUrl?: string; icon?: string};
export type LogicalTab = {id: string; title: string; url: string; spaceId: string; pinned: boolean; nativeTabId?: number};
export type Organization = {ownerGeneration: string; revision: string; activeSpaceId: string; spaces: Space[]; tabs: LogicalTab[]};

/** The host's own text field, shown while the page loads on a cold open, and what was typed there. */
export type NativeInput =
  | {active: true; revision: string; text: string; selectionStart: number; selectionEnd: number; composing: boolean}
  | {active: false; accepted?: boolean; submit?: boolean};

export type CommandContext = {
  success: true;
  paletteDocumentId: string;
  mode: Mode;
  generation: string;
  nativeInput: NativeInput;
  windowId: number;
  incognito: boolean;
  activeTabId?: number;
  activeUrl?: string;
  pictureInPicture?: {active: boolean; available: boolean};
  developer?: {success: boolean; developerMode: boolean; devToolsAvailable: boolean};
  commands: Command[];
  contextActions?: {pageAvailable: boolean; selectedAvailable: boolean; selectedCount: number};
  windowTabIds?: number[];
  switcherAvailable?: boolean;
  /** Whether an address may open in a Ghost over this window (section 9.2). */
  ghostAvailable?: boolean;
  organization?: Organization;
  invokingApp?: {bundleId: string; name: string};
};

export type ContextFailure = {success: false; error: string; paletteDocumentId?: string};

/** The host's reply is untyped in the API definition; this is the one place its shape is asserted. */
export const asContextReply = (reply: unknown) => reply as CommandContext | ContextFailure;

/** The reply less what a switched-off experiment takes away (Settings › Experiments): Ghost tabs' toggle and Option-Shift-Return,
 * and Pop Out's and Smart Copy's commands. */
export const withExperiments = <Reply extends CommandContext | ContextFailure>(reply: Reply, experiments: Experiments): Reply =>
  reply.success ? {...reply, ghostAvailable: reply.ghostAvailable === true && experiments.ghostTabs, commands: reply.commands.filter(command => offersCommand(command.commandId, experiments))} : reply;
