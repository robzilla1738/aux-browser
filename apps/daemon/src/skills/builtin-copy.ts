import {createHash} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const MANIFEST = '.bootstrap-manifest.json';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** The bundle's built-in skills: `<daemon resources>/static/skills/builtin`, beside the entry's `node-development/`. */
export const builtinSkillsSource = (entryFile: string) => path.resolve(path.dirname(entryFile), '..', 'static', 'skills', 'builtin');

type SourceFile = {file: string; size: number; mtimeMs: number};
function sourceFiles(root: string): Map<string, SourceFile> {
  const found = new Map<string, SourceFile>();
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, {withFileTypes: true})) {
      const file = path.join(folder, entry.name), relative = path.relative(root, file).split(path.sep).join('/');
      if (process.platform === 'win32' && (relative === 'apple-passwords' || relative.startsWith('apple-passwords/'))) continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const stat = statSync(file);
        found.set(`builtin/${relative}`, {file, size: stat.size, mtimeMs: stat.mtimeMs});
      }
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

/** A folder that must be a real one, made if missing. */
function realFolder(folder: string) {
  mkdirSync(folder, {recursive: true});
  const found = lstatSync(folder);
  if (found.isSymbolicLink() || !found.isDirectory()) throw new Error(`${folder} must be a folder of its own, not a link`);
}

export function syncAccountBuiltinSkills(taskRoot: string, source: string, {write = work => work(), log = () => {}}: {
  write?: <R>(work: () => R) => R;
  log?: (message: string) => void;
} = {}): {added: number; updated: number; deleted: number} {
  const files = sourceFiles(source);
  if (!files.size) {
    log('[Bootstrap] No builtin skills found, skipping');
    return {added: 0, updated: 0, deleted: 0};
  }
  const skills = path.join(taskRoot, 'skills'), manifestFile = path.join(skills, MANIFEST);
  write(() => realFolder(skills));
  const inside = (key: string) => {
    const target = path.resolve(skills, key);
    if (path.relative(skills, target).startsWith('..') || path.isAbsolute(path.relative(skills, target))) throw new Error(`${key} is outside the skills folder`);
    return target;
  };
  let manifest: Record<string, string> = {}, stamped: string | undefined;
  if (existsSync(manifestFile)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestFile, 'utf8')) as {files?: Record<string, string>; source?: string};
      manifest = parsed.files ?? {};
      stamped = typeof parsed.source === 'string' ? parsed.source : undefined;
    } catch {
      log('[Skills] Rebuilding corrupt builtin skill manifest');
      write(() => renameSync(manifestFile, `${manifestFile}.corrupt-${Date.now()}`));
      manifest = {};
    }
  }
  for (const key of Object.keys(manifest)) inside(key);
  const fingerprint = sha256(Buffer.from(JSON.stringify([...files].map(([key, file]) => [key, file.size, file.mtimeMs]).sort())));
  const isRegularFile = (file: string) => {
    return lstatSync(file, {throwIfNoEntry: false})?.isFile() === true;
  };
  const sameKeys = Object.keys(manifest).length === files.size && [...files.keys()].every(key => manifest[key] !== undefined);
  if (sameKeys && stamped === fingerprint && [...files.keys()].every(key => isRegularFile(inside(key)))) return {added: 0, updated: 0, deleted: 0};
  const hashes = new Map<string, string>();
  let added = 0, updated = 0, deleted = 0;
  for (const [key, sourceFile] of files) {
    const contents = readFileSync(sourceFile.file), hash = sha256(contents);
    hashes.set(key, hash);
    const target = inside(key), known = manifest[key];
    if (known === hash && isRegularFile(target)) continue;
    write(() => {
      // Its folders made as real folders, one at a time from the skills folder down.
      let folder = skills;
      for (const part of path.relative(skills, path.dirname(target)).split(path.sep).filter(Boolean)) realFolder(folder = path.join(folder, part));
      const existing = lstatSync(target, {throwIfNoEntry: false});
      if (existing && !existing.isFile()) throw new Error(`${target} must be a regular file`);
      writeFileSync(target, contents);
    });
    if (known === undefined) added++;
    else updated++;
  }
  for (const key of Object.keys(manifest)) {
    if (files.has(key)) continue;
    const target = inside(key);
    write(() => {
      rmSync(target, {force: true});
      // Its now-empty parent folders, up to the skills folder.
      for (let folder = path.dirname(target); folder !== skills && folder.startsWith(skills); folder = path.dirname(folder)) {
        try {
          rmdirSync(folder);
        } catch {
          break;
        }
      }
    });
    deleted++;
  }
  if (added || updated || deleted || stamped !== fingerprint) {
    write(() => writeFileSync(manifestFile, JSON.stringify({source: fingerprint, files: Object.fromEntries(hashes)}, null, 2)));
    if (added || updated || deleted) log(`[Skills] Synced +${added} ~${updated} -${deleted} files`);
  }
  return {added, updated, deleted};
}
