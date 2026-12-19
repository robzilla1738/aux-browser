import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {orderedSpaces, type ExportEntry, type OrganizationExport} from '../../../shared/spaces-file.ts';
import {createTabsNamespace} from '../aux-modules.ts';
import {cliBinding} from '../browser/cli-binding.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

type ListedTab = {
  id: string;
  url?: string;
  title?: string;
  faviconUrl?: string;
  active?: boolean;
  windowId?: number;
  folderId?: string;
  pane?: 'left' | 'right';
  ghost?: boolean;
  splitId?: string;
  partnerTargetId?: string;
};
type ListedFolder = {id: string; title: string; parentId?: string};
type NormalizedTab = {
  id: string;
  url: string;
  title: string;
  faviconUrl: string;
  active: boolean;
  windowId?: number | undefined;
  folderId?: string | undefined;
  pane?: 'left' | 'right';
  ghost?: boolean;
  splitId?: string;
  partnerTargetId?: string;
};

type OrgSpaceMeta = {
  spaceId: string;
  groupKey: string;
  name: string;
  icon?: string;
  color?: string;
  order: number;
  entries?: ExportEntry[];
};

type RouteListReply = {
  ok?: boolean;
  profile?: {
    id?: string;
    name?: string;
    spacesReady?: boolean;
    spaces?: {id?: unknown; name?: unknown}[];
  };
};

export type RemoteTabCollection = {
  profileId: string;
  spaceId?: string;
  name?: string;
  label: string;
  icon?: string;
  color?: string;
  order?: number;
  loaded?: boolean;
  folders?: ListedFolder[];
  tabs: NormalizedTab[];
};

const METADATA_TIMEOUT_MS = 3_000;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const GENERIC_PROFILE_LABEL = /^(?:default|profile\s+\d+|person\s+\d+)$/i;

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isDefaultAuraTheme(theme: Record<string, unknown>): boolean {
  const tint = trimmed(theme.tint).toUpperCase();
  if (tint !== '#0C0C0C') return false;
  const colors = Array.isArray(theme.colors) ? theme.colors.map(item => trimmed(item).toUpperCase()) : [];
  if (colors[0] === '#0C0C0C' && colors[1] === '#8BA8DE') return true;
  const modes = theme.modes as {for?: unknown; dark?: {colors?: unknown[]}} | undefined;
  return trimmed(modes?.for).toUpperCase() === '#0C0C0C'
    && Array.isArray(modes?.dark?.colors)
    && trimmed(modes.dark.colors[0]).toUpperCase() === '#0C0C0C';
}

/** Matches Chromium's `aux_theme::SpaceColor`, leaving the default near-black Aura ground monochromatic. */
export function spaceThemeColor(theme: Record<string, unknown> | null | undefined): string | undefined {
  if (!theme || typeof theme !== 'object') return undefined;
  const tint = trimmed(theme.tint);
  const strength = typeof theme.tintStrength === 'number' ? theme.tintStrength : 0;
  if (!HEX_COLOR.test(tint) || strength <= 0 || isDefaultAuraTheme(theme)) return undefined;
  return tint.toLowerCase();
}

function isGenericProfileName(name: string, profileId: string): boolean {
  return !name || name === profileId || GENERIC_PROFILE_LABEL.test(name);
}

function normalizeUrlForMatch(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return value.replace(/#.*$/, '');
  }
}

function resolveProfilePath(daemon: Daemon, profileId: string): string | undefined {
  const all = daemon.data.accounts.getAll();
  return all.profileAccountBindings[profileId]?.profilePath ?? all.profileBindings[profileId]?.profilePath;
}

function isDefaultProfileId(daemon: Daemon, profileId: string): boolean {
  const folder = resolveProfilePath(daemon, profileId);
  return folder ? path.basename(folder) === 'Default' : profileId === 'Default';
}

// iOS retains its last good per-Mac snapshot on a failed refresh. A successful
// profile-only response, even an empty one, replaces it on older clients.
function directoryUnavailable() {
  return new TRPCError({code: 'PRECONDITION_FAILED', message: 'The Mac’s Spaces are still loading. Try again shortly.'});
}

function parseOrganizationSpaces(reply: unknown): Map<string, OrgSpaceMeta> {
  const state = reply as Partial<OrganizationExport> | undefined;
  if (!Array.isArray(state?.spaces)) throw directoryUnavailable();
  const ids = new Set<string>();
  for (const space of state.spaces) {
    const id = space?.spaceId;
    if (typeof id !== 'string' || !id.trim() || id !== id.trim() || ids.has(id)) throw directoryUnavailable();
    ids.add(id);
  }
  const ordered = orderedSpaces(state.spaces);
  const byId = new Map<string, OrgSpaceMeta>();
  for (const [order, space] of ordered.entries()) {
    const icon = trimmed(space.icon);
    const color = spaceThemeColor(space.theme);
    byId.set(space.spaceId, {
      spaceId: space.spaceId,
      groupKey: typeof space.groupKey === 'string' ? space.groupKey : '',
      name: trimmed(space.name),
      ...(icon ? {icon} : {}),
      ...(color ? {color} : {}),
      order,
      ...(Array.isArray(space.entries) ? {entries: space.entries} : {}),
    });
  }
  return byId;
}

function resolveSpaceMeta(raw: {id: string; name: string}, orgById: ReadonlyMap<string, OrgSpaceMeta>) {
  const org = orgById.get(raw.id);
  const name = org?.name || raw.name;
  return {
    spaceId: raw.id,
    name,
    icon: org?.icon,
    color: org?.color,
    order: org?.order,
    entries: org?.entries,
  };
}

function sortByOrder<T extends {order?: number | undefined}>(entries: T[]): T[] {
  return [...entries].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
}

function splitTabsAcrossSpaces(
  profileId: string,
  profileSpaces: ReturnType<typeof resolveSpaceMeta>[],
  tabs: NormalizedTab[],
  folders: ListedFolder[] | undefined,
  activeSpaceId: string | undefined,
  fallbackLabel: string,
): RemoteTabCollection[] {
  const folderToSpace = new Map<string, string>();
  const urlOwners = new Map<string, Set<string>>();
  const urlTitleOwners = new Map<string, Set<string>>();
  const recordOwner = (map: Map<string, Set<string>>, key: string, spaceId: string) => {
    if (!key) return;
    let owners = map.get(key);
    if (!owners) map.set(key, owners = new Set());
    owners.add(spaceId);
  };

  for (const space of profileSpaces) {
    for (const entry of space.entries ?? []) {
      if (entry.kind === 'folder') {
        folderToSpace.set(entry.entryId, space.spaceId);
      } else if (entry.kind === 'tab' && !entry.pinned && entry.launchUrl) {
        const key = normalizeUrlForMatch(entry.launchUrl);
        recordOwner(urlOwners, key, space.spaceId);
        const title = trimmed(entry.title);
        if (title) recordOwner(urlTitleOwners, `${key}\0${title}`, space.spaceId);
      }
    }
  }

  // Inherit folder space ownership along parent chains when a nested folder was created after the last export.
  if (folders?.length) {
    const folderById = new Map(folders.map(folder => [folder.id, folder]));
    const resolveFolderSpace = (id: string, depth = 0): string | undefined => {
      const direct = folderToSpace.get(id);
      if (direct || depth > 32) return direct;
      const parentId = folderById.get(id)?.parentId;
      if (!parentId) return undefined;
      const inherited = resolveFolderSpace(parentId, depth + 1);
      if (inherited) folderToSpace.set(id, inherited);
      return inherited;
    };
    for (const folder of folders) resolveFolderSpace(folder.id);
  }

  const validSpaceIds = new Set(profileSpaces.map(space => space.spaceId));
  const defaultSpaceId = (activeSpaceId && validSpaceIds.has(activeSpaceId) ? activeSpaceId : undefined) ?? profileSpaces[0]!.spaceId;
  const tabsBySpace = new Map<string, NormalizedTab[]>(profileSpaces.map(space => [space.spaceId, []]));
  const foldersBySpace = new Map<string, ListedFolder[]>(profileSpaces.map(space => [space.spaceId, []]));

  for (const folder of folders ?? []) {
    const owner = folderToSpace.get(folder.id) ?? defaultSpaceId;
    foldersBySpace.get(owner)?.push(folder);
  }

  const uniqueOwner = (owners: Set<string> | undefined): string | undefined =>
    owners?.size === 1 ? owners.values().next().value : undefined;

  for (const tab of tabs) {
    const fromFolder = tab.folderId ? folderToSpace.get(tab.folderId) : undefined;
    const normalizedUrl = normalizeUrlForMatch(tab.url);
    const fromUrlTitle = fromFolder ? undefined : uniqueOwner(urlTitleOwners.get(`${normalizedUrl}\0${trimmed(tab.title)}`));
    const fromUrl = fromFolder || fromUrlTitle ? undefined : uniqueOwner(urlOwners.get(normalizedUrl));
    const targetSpace = fromFolder ?? fromUrlTitle ?? fromUrl ?? defaultSpaceId;
    tabsBySpace.get(targetSpace)?.push(tab);
  }

  return profileSpaces.map(space => {
    const spaceFolders = foldersBySpace.get(space.spaceId);
    const label = space.name || fallbackLabel;
    return {
      profileId,
      spaceId: space.spaceId,
      name: label,
      label,
      ...(space.icon ? {icon: space.icon} : {}),
      ...(space.color ? {color: space.color} : {}),
      ...(space.order !== undefined ? {order: space.order} : {}),
      loaded: true,
      ...(folders !== undefined ? {folders: spaceFolders ?? []} : {}),
      tabs: tabsBySpace.get(space.spaceId) ?? [],
    };
  });
}

/** A profile's open tabs, as its extension lists them. */
export const listOpenTabs = (daemon: Daemon) => async (accountId: number, profileId: string) => {
  const reply = await daemon.bridge.runCommand({method: 'Aux.listTabs', params: {accountId, includeFolders: true}},
    {accountId, profileId, browserMode: 'default'}) as {items?: ListedTab[]; folders?: ListedFolder[]};
  return {
    tabs: (reply?.items ?? []).map(tab => ({
      id: tab.id,
      url: tab.url ?? '',
      title: tab.title ?? '',
      faviconUrl: tab.faviconUrl ?? '',
      active: tab.active === true,
      windowId: tab.windowId,
      folderId: tab.folderId,
      ...(tab.pane === 'left' || tab.pane === 'right' ? {pane: tab.pane} : {}),
      ...(typeof tab.ghost === 'boolean' ? {ghost: tab.ghost} : {}),
      ...(typeof tab.splitId === 'string' && tab.splitId ? {splitId: tab.splitId} : {}),
      ...(typeof tab.partnerTargetId === 'string' && tab.partnerTargetId ? {partnerTargetId: tab.partnerTargetId} : {}),
    })),
    folders: reply?.folders?.map(({id, title, parentId}) => ({id, title, ...(parentId !== undefined ? {parentId} : {})})),
  };
};

/** Every connected browser profile's open tabs alongside real Space names, icons, theme colors, and sidebar order. */
export const listRemoteTabs = (daemon: Daemon) => async (accountId: number): Promise<{profiles: RemoteTabCollection[]; spaces?: RemoteTabCollection[]}> => {
  const connected = cliBinding(daemon).listCliBrowserProfiles(accountId).filter(profile => profile.connected);
  if (!connected.length) throw directoryUnavailable();

  const defaultProfile = connected.find(profile => isDefaultProfileId(daemon, profile.profileId)) ?? connected[0]!;
  const orgPromise = daemon.bridge.runCommand(
    {method: 'Aux.getOrganizationSyncState', params: {}},
    {accountId, profileId: defaultProfile.profileId, browserMode: 'default'},
    {timeoutMs: METADATA_TIMEOUT_MS},
  ).then(parseOrganizationSpaces, (error: unknown) => {
    // Only a browser that explicitly lacks the directory may use route IDs.
    if (error instanceof Error && (error.message === 'Unsupported command: Aux.getOrganizationSyncState'
      || error.message === 'This browser has no auxBrowserPreferences.getOrganizationSyncState.')) return null;
    throw directoryUnavailable();
  });

  const openTabs = listOpenTabs(daemon);
  const listings = Promise.all(connected.map(async ({profileId, label}) => {
    try {
      const [listed, routed] = await Promise.all([
        openTabs(accountId, profileId),
        daemon.bridge.runCommand(
          {method: 'Aux.routeBrowserLink', params: {operation: 'list'}},
          {accountId, profileId, browserMode: 'default'},
          {timeoutMs: METADATA_TIMEOUT_MS},
        ).catch(() => undefined) as Promise<RouteListReply | undefined>,
      ]);
      return {profileId, fallbackLabel: label, listed, routed};
    } catch {
      return null;
    }
  }));

  const [directory, perProfile] = await Promise.all([orgPromise, listings]);
  if (directory?.size === 0) {
    // With no spaces iOS 67 treats profiles as the sidebar. Do not publish a
    // contradictory snapshot or discard live tabs while the browser starts.
    if (perProfile.some(item => !item || item.listed.tabs.length || item.listed.folders?.length)) throw directoryUnavailable();
    return {profiles: []};
  }
  const orgById = directory ?? new Map<string, OrgSpaceMeta>();
  const profiles: RemoteTabCollection[] = [];
  const spaces: RemoteTabCollection[] = [];

  for (const item of perProfile) {
    if (!item) continue;
    const {profileId, fallbackLabel, listed, routed} = item;
    const rawSpaces = routed?.ok === true && Array.isArray(routed.profile?.spaces)
      ? routed.profile.spaces
          .filter((space): space is {id: string; name?: unknown} => typeof space?.id === 'string' && space.id.trim().length > 0)
          .map(space => ({id: space.id.trim(), name: trimmed(space.name)}))
      : [];

    // Fallback when routeBrowserLink omits spaces on the default profile but Organization Sync returned them.
    const fallbackDefaultSpaces = rawSpaces.length === 0 && isDefaultProfileId(daemon, profileId)
      ? [...orgById.values()].filter(space => space.groupKey === 'default').map(space => ({id: space.spaceId, name: space.name}))
      : [];

    const unique = new Map((rawSpaces.length ? rawSpaces : fallbackDefaultSpaces).map(space => [space.id, space]));
    const resolvedSpaces = sortByOrder([...unique.values()].map(space => resolveSpaceMeta(space, orgById)));

    if (resolvedSpaces.length === 1) {
      const space = resolvedSpaces[0]!;
      const profileName = routed?.ok === true ? trimmed(routed.profile?.name) : '';
      const label = space.name || (!isGenericProfileName(profileName, profileId) ? profileName : fallbackLabel);
      const entry: RemoteTabCollection = {
        profileId,
        spaceId: space.spaceId,
        name: label,
        label,
        ...(space.icon ? {icon: space.icon} : {}),
        ...(space.color ? {color: space.color} : {}),
        ...(space.order !== undefined ? {order: space.order} : {}),
        loaded: true,
        ...(listed.folders ? {folders: listed.folders} : {}),
        tabs: listed.tabs,
      };
      profiles.push(entry);
      spaces.push(entry);
    } else if (resolvedSpaces.length > 1) {
      const activeSpaceReply = await daemon.bridge.runCommand(
        {method: 'Aux.memorySpace', params: {}},
        {accountId, profileId, browserMode: 'default'},
        {timeoutMs: METADATA_TIMEOUT_MS},
      ).catch(() => undefined) as {spaceId?: unknown} | undefined;
      const activeSpaceId = typeof activeSpaceReply?.spaceId === 'string' && activeSpaceReply.spaceId ? activeSpaceReply.spaceId : undefined;

      const split = splitTabsAcrossSpaces(profileId, resolvedSpaces, listed.tabs, listed.folders, activeSpaceId, fallbackLabel);
      spaces.push(...split);

      const primary = resolvedSpaces[0]!;
      const combinedNames = resolvedSpaces.map(space => space.name).filter(Boolean).join(' · ');
      const profileLabel = combinedNames || fallbackLabel;
      profiles.push({
        profileId,
        spaceId: primary.spaceId,
        name: profileLabel,
        label: profileLabel,
        ...(primary.icon ? {icon: primary.icon} : {}),
        ...(primary.color ? {color: primary.color} : {}),
        ...(primary.order !== undefined ? {order: primary.order} : {}),
        loaded: true,
        ...(listed.folders ? {folders: listed.folders} : {}),
        tabs: listed.tabs,
      });
    } else {
      const profileName = routed?.ok === true ? trimmed(routed.profile?.name) : '';
      const label = !isGenericProfileName(profileName, profileId) ? profileName : fallbackLabel;
      const entry: RemoteTabCollection = {
        profileId,
        label,
        ...(listed.folders ? {folders: listed.folders} : {}),
        tabs: listed.tabs,
      };
      profiles.push(entry);
    }
  }

  // Chromium can keep retired profiles connected, each with its own starter “Main”.
  // The sidebar directory owns membership. Keep all open tabs in profiles even if
  // their Space cannot be resolved, and use route IDs only on older Macs.
  const visible = new Map<string, RemoteTabCollection>();
  for (const entry of spaces) {
    const id = entry.spaceId;
    if (!id) continue;
    const org = orgById.get(id);
    if (orgById.size && !org) continue;
    const previous = visible.get(id);
    if (previous) {
      const matchesGroup = (row: RemoteTabCollection) =>
        Boolean(org?.groupKey) && (org?.groupKey === 'default') === isDefaultProfileId(daemon, row.profileId);
      const previousOwns = matchesGroup(previous);
      const candidateOwns = matchesGroup(entry);
      if (previousOwns && !candidateOwns) continue;
      if (previousOwns === candidateOwns && previous.tabs.length >= entry.tabs.length) continue;
    }
    visible.set(id, entry);
  }
  for (const space of orgById.values()) {
    if (visible.has(space.spaceId)) continue;
    const label = space.name || 'Space';
    visible.set(space.spaceId, {
      profileId: space.spaceId,
      spaceId: space.spaceId,
      name: label,
      label,
      ...(space.icon ? {icon: space.icon} : {}),
      ...(space.color ? {color: space.color} : {}),
      order: space.order,
      loaded: false,
      tabs: [],
    });
  }

  return {
    profiles: sortByOrder(profiles),
    ...(visible.size ? {spaces: sortByOrder([...visible.values()])} : {}),
  };
};

export const create = (core: Core, daemon: Daemon): ProcedureRecord =>
  createTabsNamespace({
    accountProcedure: core.accountProcedure,
    openTabs: {
      listCliBrowserProfiles: (accountId: number) => cliBinding(daemon).listCliBrowserProfiles(accountId),
      listOpenTabs: listOpenTabs(daemon),
      listRemoteTabs: listRemoteTabs(daemon),
    },
  }) as ProcedureRecord;
