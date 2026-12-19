/* See THIRD_PARTY.md for applicable source credits. */
import {randomBytes} from 'node:crypto';
import {mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

export const DEFAULT_LOGIN = 'default';
export const CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
const ID = /^login-[0-9a-f]{12}$/;
const realOf = folder => { try { return realpathSync(folder); } catch { return path.resolve(folder); } };

/** The logins, in `file` (Aux's own folder): `{version: 2, logins: [id], last, folders?}`; each one's folder is
 * `<root>/<id>`, or for one adopted, `folders[id]`. */
export function createClaudeLogins(file, {root, home = homedir()}) {
  const adopted = value => Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
    .filter(([id, folder]) => ID.test(id) && typeof folder === 'string' && path.isAbsolute(folder)));
  const read = () => {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (saved?.version !== 2) return {logins: [], last: null, folders: {}};
      return {logins: (Array.isArray(saved.logins) ? saved.logins : []).filter(id => ID.test(id)), last: typeof saved.last === 'string' ? saved.last : null,
        folders: adopted(saved.folders)};
    } catch { return {logins: [], last: null, folders: {}}; }
  };
  const folderIn = (state, id) => state.folders[id] ?? path.join(root, id);
  const write = state => {
    mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({version: 2, ...state}, null, 1)}\n`, {mode: 0o600});
    renameSync(temporary, file);
  };
  const ids = () => [DEFAULT_LOGIN, ...read().logins];
  return {
    /** Every login, the person's own first: `{id, folder?}`; theirs has no folder of Aux's. */
    list: () => { const state = read(); return [DEFAULT_LOGIN, ...state.logins].map(id => ({id, ...(id === DEFAULT_LOGIN ? {} : {folder: folderIn(state, id)})})); },
    /** The folder a turn on `id` runs with, in CLAUDE_CONFIG_DIR; none for the person's own login. */
    folderOf: id => { const state = read(); return id !== DEFAULT_LOGIN && state.logins.includes(id) ? folderIn(state, id) : undefined; },
    /** The login that is the config folder `folder` (an existing one, by its real path), added if Aux has none yet;
     * `~/.claude` is the person's own login. */
    adopt(folder) {
      const real = realpathSync(folder);
      if (!statSync(real).isDirectory()) throw Error('That Claude Code folder is unavailable.');
      if (real === realOf(path.join(home, '.claude'))) return DEFAULT_LOGIN;
      const state = read(), known = [...state.logins].find(id => realOf(folderIn(state, id)) === real);
      if (known) return known;
      if (real === realOf(root) || real.startsWith(`${realOf(root)}${path.sep}`)) throw Error('That Claude Code folder is one of Aux’s own.');
      const id = `login-${randomBytes(6).toString('hex')}`;
      write({...state, logins: [...state.logins, id], folders: {...state.folders, [id]: real}});
      return id;
    },
    /** A new login: an empty folder of its own (0700), which the person signs in with `claude auth login`. */
    add() {
      const state = read();
      const id = `login-${randomBytes(6).toString('hex')}`;
      mkdirSync(path.join(root, id), {recursive: true, mode: 0o700});
      write({...state, logins: [...state.logins, id]});
      return id;
    },
    /** Aux stops using it; its folder and sign-in stay as they are. */
    remove(id) {
      const state = read();
      const {[id]: _, ...folders} = state.folders;
      write({logins: state.logins.filter(other => other !== id), last: state.last === id ? null : state.last, folders});
    },
    /** The login a chat's turn starts on: its own while that is still added, else the one a turn last ran well on. */
    pick(own) {
      const known = ids(), {last} = read();
      return known.includes(own) ? own : known.includes(last) ? last : DEFAULT_LOGIN;
    },
    /** The login after `id` that this turn hasn't tried (`tried`), going round. */
    next(id, tried) {
      const known = ids(), at = known.indexOf(id);
      return [...known.slice(at + 1), ...known.slice(0, Math.max(at, 0))].find(other => !tried.has(other));
    },
    /** A turn ran well on `id`: new chats start there. */
    used(id) {
      const state = read();
      if (state.last !== id && ids().includes(id)) write({...state, last: id});
    },
    last: () => { const {last} = read(); return ids().includes(last) ? last : DEFAULT_LOGIN; },
  };
}
