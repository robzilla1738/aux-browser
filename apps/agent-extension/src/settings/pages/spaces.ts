import {countsOf, parseSpacesFile, SPACES_FILE_EXTENSION, SpacesFileError, type SpacesFile} from '../../../../shared/spaces-file.ts';
import {t} from '../../strings/t.ts';

export {ROWS} from './spaces-definition.ts';

export type ListedSpace = {spaceId: string; groupKey?: string; name: string; icon: string; isolated: boolean; sync: boolean; complete: boolean; pins: number; tabs: number; bookmarks: number};
export type SpacesList = {syncing: boolean; spaces: ListedSpace[]};
export type MoveSpaceSignInsRequest = {spaceId: string; targetGroupKey?: string};
export type MoveSpaceSignInsResult = {moved: boolean; newSpaceId?: string};
export type SignInGroup = {groupKey: string; name: string; members: ListedSpace[]};
export type Exported = {fileName: string; mimeType: string; text: string};
export type Imported = {spaces: {spaceId: string; name: string; sync: boolean}[]; deferred: number; refused: number; linksLeftOut: number};

/** A Space's display name, falling back to "Untitled Space" when unnamed. */
export const spaceLabel = (space: Pick<ListedSpace, 'name'>): string => space.name || t('Untitled Space');

/** Other Spaces sharing this Space's Chromium profile group, in browser order. */
export function groupPeers(space: ListedSpace, allSpaces: readonly ListedSpace[]): ListedSpace[] {
  if (!space.groupKey) return [];
  return allSpaces.filter(other => other.spaceId !== space.spaceId && other.groupKey === space.groupKey);
}

/** How shared sign-ins read from a list of peer Spaces: "Shares sign-ins with Work" or "+ N more". */
export function sharedSignInsLine(peers: readonly ListedSpace[]): string | undefined {
  if (!peers.length) return undefined;
  const first = spaceLabel(peers[0]!);
  return peers.length === 1 ? t('Shares sign-ins with {1}', first) : t('Shares sign-ins with {1} + {2} more', first, peers.length - 1);
}

/** Sign-in actions available for a Space: splitting into its own group (when sharing) and other data groups it can join. */
export function signInChoices(space: ListedSpace, allSpaces: readonly ListedSpace[]): {canSeparate: boolean; otherGroups: SignInGroup[]} {
  if (!space.groupKey) return {canSeparate: false, otherGroups: []};
  const canSeparate = groupPeers(space, allSpaces).length > 0;
  const byKey = new Map<string, SignInGroup>();
  for (const other of allSpaces) {
    if (!other.groupKey || other.groupKey === space.groupKey) continue;
    const group = byKey.get(other.groupKey);
    if (group) group.members.push(other);
    else byKey.set(other.groupKey, {groupKey: other.groupKey, name: spaceLabel(other), members: [other]});
  }
  return {canSeparate, otherGroups: [...byKey.values()]};
}

/** What a Space holds, in a few words: "3 pins · 1 tab · 12 bookmarks", or that it is empty. */
export function contents({pins, tabs, bookmarks}: {pins: number; tabs: number; bookmarks: number}): string {
  const parts = [
    pins ? (pins === 1 ? t('1 pin') : t('{1} pins', pins)) : '',
    tabs ? (tabs === 1 ? t('1 tab') : t('{1} tabs', tabs)) : '',
    bookmarks ? (bookmarks === 1 ? t('1 bookmark') : t('{1} bookmarks', bookmarks)) : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('Empty');
}

function signInStatus(space: ListedSpace, allSpaces: readonly ListedSpace[]): string {
  if (allSpaces.length <= 1) return '';
  if (!space.groupKey) return space.isolated ? t('Own sign-ins') : '';
  return sharedSignInsLine(groupPeers(space, allSpaces)) ?? t('Own sign-ins');
}

/** The line under a Space in the list. */
export function describeSpace(space: ListedSpace, allSpaces: readonly ListedSpace[] = [space]): string {
  const held = space.complete ? contents(space) : t('Open this Space once to include its pins and bookmarks');
  return [held, signInStatus(space, allSpaces), space.sync ? '' : t('On this Mac only')].filter(Boolean).join(' · ');
}

/** The file reader's words are English (the daemon shares it): each one the page knows goes through the catalog; one with a
 * Space's name or number in it is a whole template. Anything else shows as it is. */
const FILE_ERRORS = [
  'This isn’t a Spaces file: it isn’t JSON.',
  'This isn’t a Spaces file exported from Aux.',
  'This Spaces file was made by a newer Aux. Update Aux to import it.',
  'This Spaces file’s version isn’t one Aux knows.',
  'This Spaces file holds no Spaces.',
];
/** `spaceName` gives a message's Space as the reader should see it: a real name exactly as written, and a Space with no
 * name, which the reader marks (`unnamedSpace`), as “Space 2” in the reader's words. */
const FILE_ERROR_PATTERNS: [RegExp, (match: RegExpExecArray, spaceName: (name?: string) => string) => string][] = [
  [/^Space (\d+) in this file isn’t readable\.$/, ([, number]) => t('Space {1} in this file isn’t readable.', number)],
  [/^The name of Space (\d+) isn’t text\.$/, ([, number]) => t('The name of Space {1} isn’t text.', number)],
  [/^The pins or tabs of “(.+)” aren’t a list\.$/, ([, name], spaceName) => t('The pins or tabs of “{1}” aren’t a list.', spaceName(name))],
  [/^“(.+)” has pins or tabs in more than (\d+) nested folders\.$/, ([, name, depth], spaceName) => t('“{1}” has pins or tabs in more than {2} nested folders.', spaceName(name), depth)],
  [/^A pin or tab in “(.+)” isn’t readable\.$/, ([, name], spaceName) => t('A pin or tab in “{1}” isn’t readable.', spaceName(name))],
  [/^A title in “(.+)” isn’t text\.$/, ([, name], spaceName) => t('A title in “{1}” isn’t text.', spaceName(name))],
  [/^“(.+)” has an item that is neither a tab nor a folder\.$/, ([, name], spaceName) => t('“{1}” has an item that is neither a tab nor a folder.', spaceName(name))],
  [/^A link in “(.+)” isn’t text\.$/, ([, name], spaceName) => t('A link in “{1}” isn’t text.', spaceName(name))],
  [/^The bookmarks of “(.+)” aren’t a list\.$/, ([, name], spaceName) => t('The bookmarks of “{1}” aren’t a list.', spaceName(name))],
  [/^“(.+)” has bookmarks in more than (\d+) nested folders once imported \(the bookmarks bar, Other Bookmarks and Mobile Bookmarks each go in a folder of their own\)\.$/,
    ([, name, depth], spaceName) => t('“{1}” has bookmarks in more than {2} nested folders once imported (the bookmarks bar, Other Bookmarks and Mobile Bookmarks each go in a folder of their own).', spaceName(name), depth)],
  [/^A bookmark in “(.+)” isn’t readable\.$/, ([, name], spaceName) => t('A bookmark in “{1}” isn’t readable.', spaceName(name))],
  [/^A bookmark title in “(.+)” isn’t text\.$/, ([, name], spaceName) => t('A bookmark title in “{1}” isn’t text.', spaceName(name))],
  [/^“(.+)” has a bookmark that is neither a link nor a folder\.$/, ([, name], spaceName) => t('“{1}” has a bookmark that is neither a link nor a folder.', spaceName(name))],
  [/^A bookmark link in “(.+)” isn’t text\.$/, ([, name], spaceName) => t('A bookmark link in “{1}” isn’t text.', spaceName(name))],
  [/^The theme of “(.+)” isn’t readable\.$/, ([, name], spaceName) => t('The theme of “{1}” isn’t readable.', spaceName(name))],
  [/^The bookmarks of “(.+)” aren’t readable\.$/, ([, name], spaceName) => t('The bookmarks of “{1}” aren’t readable.', spaceName(name))],
];

export function fileError(error: SpacesFileError): string {
  const {message, unnamedSpace} = error;
  if (FILE_ERRORS.includes(message)) return t(message);
  const spaceName = (name = ''): string => (unnamedSpace !== undefined && name === `Space ${unnamedSpace}` ? t('Space {1}', unnamedSpace) : name);
  for (const [pattern, words] of FILE_ERROR_PATTERNS) {
    const match = pattern.exec(message);
    if (match) return words(match, spaceName);
  }
  return message;
}

function readFile(text: string): SpacesFile {
  try { return parseSpacesFile(text); } catch (error) {
    throw error instanceof SpacesFileError ? new SpacesFileError(fileError(error)) : error;
  }
}

export type Review = {rows: {index: number; name: string; detail: string; isHere: boolean}[];
  /** Ticked at first: the Spaces not here yet; every one, as copies, when all of them are (a file this Mac just exported). */
  chosen: number[];
  /** Every Space in the file is already here. */
  isAllHere: boolean};

/** A chosen file read for review: each Space with what it holds, and whether it is on this Mac already (it then imports as
 * a copy, and isn't chosen at first unless every Space in the file is here). */
export function reviewOf(text: string, here: readonly string[]): Review {
  const file = readFile(text);
  const rows = file.spaces.map((space, index) => {
    const isHere = here.includes(space.id);
    const detail = [space.complete ? contents(countsOf(space)) : t('Names only: its pins and bookmarks weren’t loaded'), space.isolated ? t('Own sign-ins') : '',
      space.sync ? '' : t('Stays on this Mac'), isHere ? t('Already here, imports as a copy') : ''].filter(Boolean).join(' · ');
    return {index, name: space.name || t('Untitled Space'), detail, isHere};
  });
  const isAllHere = rows.every(row => row.isHere);
  return {rows, isAllHere, chosen: rows.filter(row => isAllHere || !row.isHere).map(row => row.index)};
}

/** The import dialog's line: what importing the file does, and why Import is off while nothing is ticked. */
export function reviewNote(review: Pick<Review, 'rows' | 'isAllHere'>, chosen: number): string {
  if (!chosen) return t('Tick the Spaces to import.');
  if (review.isAllHere) return review.rows.length === 1 ? t('This Space is already here. Importing it adds a copy, after the Spaces here.') : t('These Spaces are already here. Importing them adds copies, after the Spaces here.');
  return t('The Spaces you choose are added as new Spaces, after the ones here.');
}

/** What an import did, for its toast. */
export function importedSummary(result: Imported): string {
  const added = result.spaces.length === 1 ? t('Imported 1 Space.') : t('Imported {1} Spaces.', result.spaces.length);
  const left = result.linksLeftOut ? (result.linksLeftOut === 1 ? t('1 link was too long to keep.') : t('{1} links were too long to keep.', result.linksLeftOut)) : '';
  const refused = result.refused ? (result.refused === 1 ? t('The browser couldn’t add 1 item.') : t('The browser couldn’t add {1} items.', result.refused)) : '';
  return [added, left, refused].filter(Boolean).join(' ');
}

/** What the open panel offers to import. */
export const SPACES_FILE_TYPE = {description: t('Aux Spaces'), accept: {'application/json': [SPACES_FILE_EXTENSION, '.json']}} as const;
