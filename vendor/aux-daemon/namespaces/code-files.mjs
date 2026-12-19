/** Quick open (OC-20): a repository's files, as git knows them (tracked, and untracked ones .gitignore doesn't
 * leave out), daemon-side watched fuzzy + symbol search (`code-fuzzy-index.mjs`), and one file's text for
 * the Code card's file view, which saves through `writeRepoFile`. */
import {isUtf8} from 'node:buffer';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {access, open, readFile, realpath, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createFuzzyFileIndex} from './code-fuzzy-index.mjs';
import {git} from './code-git.mjs';

const MAX_FILES = 100_000, MAX_TEXT = 512 * 1024;

/** `root`'s files, relative to it, sorted; `truncated` when there were more than MAX_FILES. */
export async function listFiles(root) {
  const result = await git(root, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'], {timeout: 20_000});
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'git couldn’t list the files.');
  const files = [...new Set(result.stdout.split('\0').filter(Boolean))];
  return {files: files.slice(0, MAX_FILES).sort(), truncated: files.length > MAX_FILES};
}

/** Checks a batch of relative paths against `.gitignore` via a single `git check-ignore -z --stdin` call. */
async function checkIgnoredPaths(root, paths) {
  if (!paths.length) return new Set();
  const result = await git(root, ['check-ignore', '-z', '--stdin'], {input: `${paths.join('\0')}\0`, timeout: 10_000});
  if (result.code === 1 && !result.stdout) return new Set();
  if (result.code !== 0 && result.code !== 1) throw new Error(result.stderr.trim() || 'git check-ignore failed');
  return new Set(result.stdout.split('\0').filter(Boolean));
}

const inside = (base, target) => { const rel = path.relative(base, target); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
/** A text's sha256, as the editor keys the version it read (over the text's UTF-8). */
export const textSha = text => createHash('sha256').update(text, 'utf8').digest('hex');
/** A file's sha256 over its bytes: the version the editor read. For a UTF-8 file it is its text's `textSha`. */
export const bytesSha = bytes => createHash('sha256').update(bytes).digest('hex');

// A byte-order mark stays in the text, so text and bytes round-trip exactly.
const UTF8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}), SHOWN = new TextDecoder('utf-8', {ignoreBOM: true});
/** Why a file that isn't UTF-8 is never saved as text, in the agent's `edit_file` words (tools/files.ts `editableBytes`). */
export const NOT_UTF8 = 'This file is not valid UTF-8, so it was left unchanged: saving it as text would replace every byte that is not UTF-8. Change it with a tool that keeps its bytes, or convert it to UTF-8 first.';

/** A file's bytes as the editor opens them: binary (a NUL early on) has no text; a file that isn't UTF-8 is shown, with
 * what isn't replaced, but `notUtf8` and never writable, since saving the shown text would rewrite those bytes. */
export function editorText(bytes) {
  if (bytes.subarray(0, 8192).includes(0)) return {binary: true, text: null};
  try {
    return {binary: false, text: UTF8.decode(bytes), sha: bytesSha(bytes)};
  } catch {
    return {binary: false, text: SHOWN.decode(bytes), sha: bytesSha(bytes), notUtf8: true, writable: false};
  }
}

/** Where a path of `root` really is (through its links), or null when that is outside the repository. A file that
 * isn't there yet is placed by its folder. */
export async function repoFilePath(root, relative) {
  const file = path.resolve(root, relative);
  if (!inside(root, file)) return null;
  const realRoot = await realpath(root);
  const real = await realpath(file).catch(async () => path.join(await realpath(path.dirname(file)).catch(() => path.dirname(file)), path.basename(file)));
  return inside(realRoot, real) ? real : null;
}

/** One file of `root` as text: null text when it's binary, too large or gone; a text file has its `sha` and whether it
 * can be written. Paths outside the repository, by `..` or a link, are refused. */
export async function readRepoFile(root, relative) {
  const real = await repoFilePath(root, relative);
  if (!real) return {path: relative, refused: true};
  const info = await stat(real).catch(() => null);
  if (!info?.isFile()) return {path: relative, missing: true, text: null};
  if (info.size > MAX_TEXT) return {path: relative, size: info.size, tooLarge: true, text: null};
  const handle = await open(real, 'r');
  try {
    const {buffer, bytesRead} = await handle.read(Buffer.alloc(info.size), 0, info.size, 0);
    const shown = editorText(buffer.subarray(0, bytesRead));
    if (shown.binary) return {path: relative, size: info.size, ...shown};
    return {path: relative, size: info.size, writable: await access(real, constants.W_OK).then(() => true, () => false), ...shown};
  } finally {
    await handle.close();
  }
}

/** Saves the Files editor's text to one file of `root` (refused outside it, as reading is). With `baseSha`, a file that
 * changed on disk since the editor read it is left as it is and comes back as the conflict: its `sha` and text now.
 * `prepare` may change the text first (the Project's format on save; a formatter that couldn't format it comes back as
 * `formatError`, the text saved as it was), and the file is checked again after it, right
 * before the write, so a change made meanwhile (the agent's) is a conflict too, never overwritten. A file there that
 * isn't UTF-8 is refused (`notUtf8`): its text would replace its bytes. */
export async function writeRepoFile(root, relative, text, {baseSha, prepare} = {}) {
  const real = await repoFilePath(root, relative);
  if (!real) return {path: relative, refused: true};
  const bytesNow = () => readFile(real).catch(error => error?.code === 'ENOENT' ? null : Promise.reject(error));
  const conflict = async () => {
    const now = await readRepoFile(root, relative);
    return {path: relative, conflict: true, sha: now.sha ?? null, text: now.text ?? null, ...(now.missing ? {missing: true} : {})};
  };
  const before = await bytesNow();
  if (before && !isUtf8(before)) return {path: relative, notUtf8: true};
  const read = before && bytesSha(before);
  if (baseSha !== undefined && read !== baseSha) return conflict();
  const {text: saved, formatter = null, formatError} = prepare ? await prepare(real, text) : {text};
  const after = await bytesNow();
  if ((after && bytesSha(after)) !== read) return conflict();
  await writeFile(real, saved, 'utf8');
  return {path: relative, sha: textSha(saved), ...(saved !== text ? {text: saved, formatter} : {}), ...(formatError ? {formatError} : {})};
}

/** Daemon-side watched file index + fuzzy search + file reader, shared by every chat on each root. */
export function createQuickOpen({onChanged, isWatching, lspSymbols}) {
  const index = createFuzzyFileIndex({listFiles, checkIgnored: checkIgnoredPaths, onChanged, isWatching, lspSymbols});
  return {
    filesOf: root => index.filesOf(root),
    searchFiles: (root, options) => index.searchFiles(root, options),
    fileOf: readRepoFile,
    stop: () => index.stop(),
  };
}
