
export const SPACES_DIR = 'spaces';

const slug = name => String(name ?? '').normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40);

/** The folder a Space's memory is kept in: its name as it was when first used, and the start of its id,
 * which is what finds it again once the Space is renamed. */
export const folderOf = (space, name) => `${SPACES_DIR}/${[slug(name), String(space).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase()].filter(Boolean).join('-')}`;

export const portableFolderOf = space => `${SPACES_DIR}/space-${space}`;

/** The first Space in the sidebar: the head of the default group's order, else the first listed. `spaces`: `{id, group, after}`. */
export function firstSpace(spaces) {
  const listed = Array.isArray(spaces) ? spaces.filter(space => space?.id) : [], own = listed.filter(space => space.group === 'default');
  return (own.find(space => !space.after) ?? own[0] ?? listed.find(space => !space.after) ?? listed[0])?.id ?? null;
}

export const HOME = Object.freeze({space: null, name: '', prefix: '', home: true});
/** A chat in another profile than home's whose Space is not known yet: no memory is its own, so it has none
 * (rather than home's) until the browser says where it is. */
export const CLOSED = Object.freeze({space: null, name: '', prefix: `${SPACES_DIR}/.unknown/`, home: false, closed: true});

/** The scope of `space` given the record (`{home, folders, names}`); an unknown or missing Space is home. */
export function scopeOf(record, space) {
  const folder = space && record?.folders?.[space];
  if (!space || !record?.home || space === record.home || !folder) return {...HOME, space: record?.home ?? null, name: record?.names?.[record?.home] ?? ''};
  return {space, name: record.names?.[space] ?? '', prefix: `${folder}/`, home: false};
}

/** Whether a memory-relative page belongs to the scope: under its folder, or for home anywhere but under `spaces/`. */
export const inScope = (scope, page) => !scope.closed && (scope.home ? !page.startsWith(`${SPACES_DIR}/`) : page.startsWith(scope.prefix));

/** The scope's pages with paths relative to its own folder. */
export const scoped = (scope, pages) => new Map([...pages].filter(([page]) => inScope(scope, page)).map(([page, text]) => [page.slice(scope.prefix.length), text]));

/** Every scope the record knows: home first, then each Space with a folder. */
export const scopes = record => [scopeOf(record, null), ...Object.keys(record?.folders ?? {}).filter(space => space !== record?.home).map(space => scopeOf(record, space))];
