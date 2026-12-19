import type {FrameHost} from './ChatFrame.tsx';

export const HOST_NEEDS = {
  /** A chat on its full page (aux-app.html): the files its turns made, and the breadcrumbs, which carry the chat menu (Share is in it). */
  page: ['files', 'headerMiddle', 'headerEnd', 'openChat', 'openSettings', 'settingsHref', 'subagents', 'auxCode', 'tabView'],
  /** A chat not made yet: it has no header and no files until it exists, and then its page is `page`. */
  'new chat': ['openSettings'],
  /** The panel beside a tab: the files, and Open full view, which is its way to the chat menu (3.2). It shows no live
   * view: the agent's tabs are in the browser beside it. */
  panel: ['files', 'openFullView', 'close', 'recentChats', 'openChat', 'openSettings', 'subagents'],
  /** A side chat or a sub-agent inside the full page's side panel: no header of its own. */
  side: ['files'],
} as const satisfies Record<string, readonly (keyof FrameHost)[]>;

export type HostKind = keyof typeof HOST_NEEDS;
export type HostOf<Kind extends HostKind> = FrameHost & {[Member in (typeof HOST_NEEDS)[Kind][number]]-?: NonNullable<FrameHost[Member]>};

/** A host of one kind, with everything that kind must give. */
export const chatHost = <Kind extends HostKind>(_kind: Kind, host: HostOf<Kind>): FrameHost => host;
