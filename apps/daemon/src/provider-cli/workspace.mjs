/** Where a CLI turn works (polish plan X-1, CWD-D, decision 2). A CLI whose repository-level
 * settings Aux can switch off (catalog `workspace: 'folder'`) runs in the chat's folder or
 * worktree; every other one keeps Aux's private turn folder. Aux's own files (MCP config,
 * instructions, images) never go into the user's folder. Nothing here starts a process: git
 * roots are found by walking up to `.git`, the way the CLIs find them. */
import {constants, existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {copyFile, cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, utimes, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

const isDirectory = folder => { try { return statSync(folder).isDirectory(); } catch { return false; } };

/** The chat's own folder, when it has one a CLI may use: absolute, an existing directory and
 * outside Aux's own state (`reachable`). */
export function chatFolder(value, reachable = () => true) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  const folder = path.resolve(value);
  return isDirectory(folder) && reachable(folder) ? folder : null;
}

/** The repository a folder belongs to: its worktree root, and the main checkout when that root
 * is a linked worktree (its `.git` is a file pointing into `<main>/.git/worktrees/<name>`). */
export function gitRoots(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    const marker = path.join(current, '.git');
    if (existsSync(marker)) {
      if (isDirectory(marker)) return {root: current, main: current};
      let gitdir;
      try { gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))?.[1]?.trim(); } catch {}
      const linked = gitdir && path.resolve(current, gitdir);
      const main = linked && path.basename(path.dirname(linked)) === 'worktrees' ? path.dirname(path.dirname(path.dirname(linked))) : current;
      return {root: current, main};
    }
    if (path.dirname(current) === current) return null;
  }
}

/** The folders from the repository root down to `folder` (just `folder` outside a repository). */
export function projectFolders(folder) {
  const repo = gitRoots(folder);
  if (!repo) return [folder];
  const chain = [];
  for (let current = folder; ; current = path.dirname(current)) {
    chain.unshift(current);
    if (current === repo.root || path.dirname(current) === current) break;
  }
  return chain;
}

/** Whether the person trusts `folder` in Claude Code: they accepted its trust prompt there or in a folder above it,
 * below their home folder (Claude Code keeps the answer in ~/.claude.json, or $CLAUDE_CONFIG_DIR/.claude.json, under
 * `projects`). Print mode never shows that prompt, so Aux reads the answer they gave it. The home folder itself never
 * counts: Claude Code asks again for each folder under it. */
export function claudeTrusted(folder, {home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR} = {}) {
  let projects;
  try { projects = JSON.parse(readFileSync(path.join(configDir || home, '.claude.json'), 'utf8'))?.projects; } catch { return false; }
  if (!projects || typeof projects !== 'object') return false;
  return trustChain(folder, home).some(entry => projects[entry]?.hasTrustDialogAccepted === true);
}

/** The folder and the folders above it, below the home folder, as given and as real paths. */
function trustChain(folder, home) {
  const chain = new Set();
  for (const start of [folder, (() => { try { return realpathSync(folder); } catch { return folder; } })()])
    for (let current = path.resolve(start); current !== home && path.dirname(current) !== current; current = path.dirname(current)) chain.add(current);
  return [...chain];
}
/** Whether the person trusts `folder` in Codex: a `[projects."<folder or one above>"]` table with `trust_level =
 * "trusted"` in ~/.codex/config.toml ($CODEX_HOME when set). */
export function codexTrusted(folder, {home = homedir(), codexHome = process.env.CODEX_HOME} = {}) {
  let text;
  try { text = readFileSync(path.join(codexHome || path.join(home, '.codex'), 'config.toml'), 'utf8'); } catch { return false; }
  const trusted = new Set([...text.matchAll(/^\[projects\."((?:[^"\\]|\\.)+)"\]\s*\n(?:[^[\n].*\n)*?trust_level\s*=\s*"trusted"/gm)].map(match => match[1].replace(/\\(.)/g, '$1')));
  return trustChain(folder, home).some(entry => trusted.has(entry));
}
/** Whether the person trusts `folder` in Cursor: its project record (~/.cursor/projects/<path as a name>) holds the
 * `.workspace-trusted` mark Cursor writes when they trust it, for that folder or one above it below their home. */
export function cursorTrusted(folder, {home = homedir()} = {}) {
  return trustChain(folder, home).some(entry => {
    try { return JSON.parse(readFileSync(path.join(home, '.cursor', 'projects', entry.replace(/^\//, '').replace(/[^A-Za-z0-9]/g, '-'), '.workspace-trusted'), 'utf8'))?.workspacePath === entry; }
    catch { return false; }
  });
}
/** Whether the folder is one the person trusts in any of their own agent CLIs (Claude Code, Codex, Cursor): the sign
 * for a CLI that keeps no trust record of its own (OpenCode, Pi) that the repository is theirs, not one they cloned. */
export const personTrusts = (folder, {home = homedir(), claudeConfigDir} = {}) =>
  claudeTrusted(folder, {home, configDir: claudeConfigDir}) || codexTrusted(folder, {home}) || cursorTrusted(folder, {home});

/** The run folder's note of the name a move took: `{target, directory, ino}`, the placeholder's inode, and `replaced` once the
 * item is in it; kept until the move has happened. */
const MOVING = '.aux-moving.json';
/** Where a turn's copies of the chat's attachments are (shareAttachments). */
export const ATTACHMENT_COPIES = '.aux-attachments';
/** What Aux itself keeps in a run folder (drivers.mjs, acp.mjs, pi.mjs, cursor-sdk.mjs, MOVING): never the person's work. */
const AUX_RUN_ENTRIES = new Set(['aux-mcp-bridge.sh', 'aux-mcp-bridge.mjs', 'aux-instructions.md', 'aux-grok-agent.md', 'aux-pi-extension.ts', 'prompt.txt',
  '.cursor', '.grok-home', '.grok-user', '.pi-sessions', 'cursor-sdk', ATTACHMENT_COPIES, MOVING]);
const AUX_RUN_PATTERN = /^aux-(?:mcp-bridge|instructions|pi-extension)-[0-9a-f]+\.(?:mjs|md|ts)$/;
const isAuxRunEntry = name => AUX_RUN_ENTRIES.has(name) || AUX_RUN_PATTERN.test(name);
/** The name `name` takes in a folder that already has one: `<name> (moved)`, then `(moved 2)` … before its extension. */
const movedName = (name, index) => {
  const {name: stem, ext} = path.parse(name);
  return index === 0 ? name : `${stem} (moved${index > 1 ? ` ${index}` : ''})${ext}`;
};
/** Moves `from` into `folder` under `name`, or the first free `movedName`, never over anything: the name is taken first with an
 * exclusive create (an empty folder or file), noted in the run folder (`MOVING`), and only this move then replaces it. The name
 * it took. A rename puts the item, its own inode, in the placeholder's place; a copy (another volume) fills the placeholder and
 * notes it `replaced` before the original goes. */
async function moveIn(from, folder, name, note) {
  const directory = (await lstat(from)).isDirectory();
  for (let index = 0; index < 1000; index++) {
    const target = movedName(name, index), to = path.join(folder, target);
    try {
      if (directory) await mkdir(to);
      else await writeFile(to, '', {flag: 'wx'});
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    const claimed = {target, directory, ino: (await lstat(to)).ino};
    await writeFile(note, JSON.stringify(claimed));
    try {
      await rename(from, to);
    } catch (error) {
      // The two folders on different volumes: copied into the name taken, then the original removed.
      if (error.code !== 'EXDEV') {
        await (directory ? rmdir(to) : rm(to)).catch(() => {});
        await rm(note, {force: true});
        throw error;
      }
      await cp(from, to, {recursive: true, preserveTimestamps: true, verbatimSymlinks: true, force: true});
      await writeFile(note, JSON.stringify({...claimed, replaced: true}));
      await rm(from, {recursive: true, force: true});
    }
    await rm(note, {force: true});
    return target;
  }
  throw new Error(`No free name for ${name} in ${folder}.`);
}
export async function adoptRunFolderWork(runDir, folder) {
  const moved = [], renamed = [], environments = [], failed = [], note = path.join(runDir, MOVING);
  // A move a crash cut short left the name it took as the empty placeholder Aux made, still that one (its inode) and not yet
  // filled: the name is the item's again. Anything else there, a moved item included, stays.
  const left = await readFile(note, 'utf8').then(JSON.parse, () => null);
  if (typeof left?.target === 'string' && path.basename(left.target) === left.target && !left.replaced) {
    const placeholder = path.join(folder, left.target), found = await lstat(placeholder).catch(() => null);
    if (found?.ino === left.ino && (left.directory ? found.isDirectory() : found.isFile() && found.size === 0))
      await (left.directory ? rmdir(placeholder) : rm(placeholder)).catch(() => {});
  }
  await rm(note, {force: true});
  for (const name of await readdir(runDir).catch(() => [])) {
    if (isAuxRunEntry(name)) continue;
    const from = path.join(runDir, name), environment = await lstat(path.join(from, 'pyvenv.cfg')).then(() => true, () => false);
    try {
      const target = await moveIn(from, folder, name, note);
      moved.push(target);
      if (target !== name) renamed.push({from: name, to: target});
      if (environment) environments.push(target);
    } catch (error) {
      failed.push({name, error: error instanceof Error ? error.message : String(error)});
    }
  }
  return {moved, renamed, environments, failed};
}

/** What the user attached to a chat (its folder's flat `attachments/`), for a CLI that can't read Aux's own folders, where the
 * chat's folder is: copies in the turn's run folder, APFS clones where the disk makes them, so no space is spent. A copy is
 * made again when its file changed; it takes the file's time, which tells that. Answers the copies' folder, or nothing when
 * the chat has no attachments. */
export async function shareAttachments(folder, runDir) {
  const from = path.join(folder, 'attachments'), to = path.join(runDir, ATTACHMENT_COPIES);
  const names = (await readdir(from, {withFileTypes: true}).catch(() => [])).filter(entry => entry.isFile()).map(entry => entry.name);
  if (!names.length) return undefined;
  await mkdir(to, {recursive: true, mode: 0o700});
  // One file that can't be copied (removed meanwhile, a full disk) doesn't hold up the turn: the others are shared, and
  // reading that one fails in the CLI as a missing file does.
  await Promise.all(names.map(async name => {
    const source = path.join(from, name), copy = path.join(to, name);
    try {
      const [given, kept] = await Promise.all([stat(source), stat(copy).catch(() => null)]);
      if (kept?.size === given.size && kept.mtimeMs === given.mtimeMs) return;
      await copyFile(source, copy, constants.COPYFILE_FICLONE);
      await utimes(copy, given.atime, given.mtime);
    } catch {}
  }));
  return to;
}

export const CLAUDE_INSTRUCTIONS = Object.freeze(['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md']);
const MAX_FILE = 40 * 1024, MAX_TOTAL = 120 * 1024, MAX_IMPORT_DEPTH = 3;

/** Whether `target` is `root` or inside it; both real paths, or both as given. */
const within = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Where a file at real path `real` may import from: the project when it is in it (a cloned
 * repository is not the person's own writing, and what its files name goes into the model
 * request), else the person's home folder when it is under that (their own file, such as a
 * CLAUDE.md above their repositories that imports from `~`), else `own`, its own folder. All real
 * paths. */
const importArea = (real, {project, home, own}) => within(project, real) ? project : within(home, real) ? home : own;

/** A file's text with Claude-style `@path` imports (a line of its own) read in place, relative to
 * the file or `~`, up to three levels deep. An import is read only where it really is, links
 * followed, inside the importing file's area (`importArea`), and what it imports follows the rule
 * of where it is itself: a chain that enters the project does not leave it again. Any other
 * import, and a missing or unreadable one, is left as written. */
function withImports(file, text, seen, depth, areas) {
  if (depth >= MAX_IMPORT_DEPTH) return text;
  const area = importArea(file, areas);
  return text.replace(/^@((?:~\/|\.{0,2}\/)?[^\s@`]+)\s*$/gm, (line, target) => {
    try {
      const resolved = realpathSync(target.startsWith('~/') ? path.join(homedir(), target.slice(2)) : path.resolve(path.dirname(file), target));
      if (!within(area, resolved)) return line;
      if (seen.has(resolved)) return '';
      const body = readFileSync(resolved, 'utf8').slice(0, MAX_FILE);
      seen.add(resolved);
      return withImports(resolved, body, seen, depth + 1, areas);
    } catch {
      return line;
    }
  });
}

/** The project's own instruction files, outermost first, for a CLI that runs with its project
 * settings off and so doesn't read them itself. `names` per folder: Claude Code reads each of
 * them, Codex the first that exists. `scope`: 'ancestors' walks up to (not into) the home
 * folder, as Claude Code does; 'project' stays inside the repository, as Codex does. The project
 * is the repository, or the chat's folder outside one. A file in a project folder is read only
 * where it really is inside the project, and so is everything it imports; a file above the
 * project is the person's own, read where its name leads inside their home folder (or its own
 * folder, outside the home folder) and importing from there. */
export function projectInstructions(folder, {names, first = false, scope = 'project'} = {}) {
  const home = homedir(), repo = gitRoots(folder);
  const folders = scope === 'ancestors' ? (() => {
    const chain = [];
    for (let current = folder; current !== home && path.dirname(current) !== current; current = path.dirname(current)) chain.unshift(current);
    return chain.length ? chain : [folder];
  })() : projectFolders(folder);
  const seen = new Set(), parts = [];
  let total = 0, project, realHome;
  try { project = realpathSync(repo?.root ?? folder); } catch { return ''; }
  try { realHome = realpathSync(home); } catch { realHome = project; }
  for (const directory of folders) {
    let own;
    try { own = realpathSync(directory); } catch { continue; }
    const areas = {project, home: realHome, own};
    for (const name of names) {
      const file = path.join(directory, name);
      let real;
      try { real = realpathSync(file); } catch { continue; }
      if (seen.has(real) || !within(importArea(own, areas), real) || !statSync(real).isFile()) continue;
      seen.add(real);
      let text;
      try { text = withImports(real, readFileSync(real, 'utf8').slice(0, MAX_FILE), seen, 0, areas).trim(); } catch { continue; }
      if (!text) continue;
      if (total + text.length > MAX_TOTAL) return parts.join('\n\n');
      total += text.length;
      parts.push(`Instructions from: ${file}\n${text}`);
      if (first) break;
    }
  }
  return parts.join('\n\n');
}
