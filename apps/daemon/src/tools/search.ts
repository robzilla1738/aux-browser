import {createHash} from 'node:crypto';
import {closeSync, existsSync, readFileSync, rmSync, statSync, writeSync} from 'node:fs';
import path from 'node:path';
import ignore, {type Ignore} from 'ignore';
import {MAX_BYTES, MAX_LINES, resolveToolPath, truncateHead, type ToolContext} from './common.ts';
import {openNewSessionTmpFile, writeNewSessionTmpFile} from './session-tmp.ts';
import {directLauncher, processEnv, type ShellContext} from './shell.ts';

export const SEARCH_TIMEOUT_MS = 60_000, SEARCH_BUFFER_BYTES = 64 * 1024 * 1024;
export const RG_DEFAULT_COUNT = 100, RG_MAX_CONTEXT = 20, FD_DEFAULT_LIMIT = 1000;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

export interface SearchContext extends Pick<ShellContext, 'launch' | 'prepare'>, Pick<ToolContext, 'taskDir' | 'memoryDir' | 'write'> {
  /** The chat's shell folder: the search's cwd. */
  shell: {cwd: string};
  /** The ripgrep to run: the agent runtime's `bin/rg`, else one on the PATH; undefined when there is none. */
  rg(): string | undefined;
  /** Set when the folder is on an SSH host: its repository's own exclusions are read by ripgrep there, not here. */
  onHost?: boolean;
}
type Found = {output: string; unread: string};
type SearchOutput = {stdin?: string; stdout?: (chunk: Buffer, stop: () => void) => void; partialListing?: boolean};

/** Where a search runs: the chat's folder as cwd, and the folder searched as ripgrep is given it (relative when inside). */
function searchRoot(context: SearchContext, given: string | undefined): {cwd: string; target: string} {
  const cwd = context.shell.cwd, resolved = resolveToolPath({cwd, taskDir: context.taskDir, memoryDir: context.memoryDir}, given ?? '.');
  const relative = path.relative(cwd, resolved);
  return {cwd, target: relative === '' ? '' : relative.startsWith('..') || path.isAbsolute(relative) ? resolved : relative};
}

/** The git repository above `folder` (its root and `info/exclude`), when the folder is below the root. */
function parentRepository(folder: string): {root: string; exclude: string} | undefined {
  for (let at = path.dirname(folder); at !== path.dirname(at); at = path.dirname(at)) {
    const git = path.join(at, '.git');
    if (!existsSync(git)) continue;
    const exclude = path.join(git, 'info', 'exclude');
    return statSync(git).isDirectory() && existsSync(exclude) ? {root: at, exclude} : undefined;
  }
  return undefined;
}
/** The repository's `info/exclude` rules seen from `folder`: an anchored rule under it is re-anchored there, one elsewhere is
 * dropped, an unanchored rule is kept. */
export function excludesFrom(rules: string, root: string, folder: string): string[] {
  const below = path.relative(root, folder).split(path.sep).join('/');
  return rules.split('\n').flatMap(raw => {
    const line = raw.trimEnd();
    if (!line || line.startsWith('#')) return [];
    const negated = line.startsWith('!'), rule = negated ? line.slice(1) : line, body = rule.replace(/\/$/, '');
    if (!body.includes('/')) return [line];
    const anchored = body.replace(/^\//, '');
    if (anchored.startsWith('**/')) return [line];
    if (!anchored.startsWith(`${below}/`)) return [];
    return [`${negated ? '!' : ''}/${anchored.slice(below.length + 1)}${rule.endsWith('/') ? '/' : ''}`];
  });
}

/** Runs ripgrep; exit 1 with no error text is no matches, exit 2 with output is the output and a note of what could not be
 * read. */
async function runRg(context: SearchContext, args: string[], cwd: string, target: string, signal?: AbortSignal, output?: SearchOutput): Promise<Found> {
  const rg = context.rg();
  if (!rg) throw new Error('ripgrep is not available here: search with bash instead (grep -rn, find).');
  const extra: string[] = [], folder = path.resolve(cwd, target || '.'), repository = context.onHost ? undefined : parentRepository(folder), write = context.write ?? (work => work());
  // The repository's own exclusions, as a file ripgrep reads for this one search: made new each time, removed after.
  let excludes: string | undefined;
  if (repository) {
    const rules = excludesFrom(readFileSync(repository.exclude, 'utf8'), repository.root, folder);
    if (rules.length) extra.push('--ignore-file', excludes = write(() => writeNewSessionTmpFile(context.taskDir, `rg-exclude-${createHash('sha1').update(rules.join('\n')).digest('hex').slice(0, 12)}.ignore`, `${rules.join('\n')}\n`)));
  }
  try {
    return await runSearch(context, rg, ['--no-config', '--color=never', ...extra, ...args, ...target ? ['--', target] : []], cwd, signal, output);
  } finally {
    if (excludes) write(() => rmSync(excludes, {force: true}));
  }
}

async function runSearch(context: SearchContext, file: string, args: string[], cwd: string, signal?: AbortSignal, {stdin, stdout, partialListing}: SearchOutput = {}): Promise<Found> {
  signal?.throwIfAborted();
  const base = {file, args, cwd};
  const prepared = await context.prepare?.(base) ?? {...base, env: processEnv()};
  signal?.throwIfAborted();
  const out: Buffer[] = [], err: Buffer[] = [];
  let size = 0, overflow = false, timedOut = false, stoppedEarly = false, streamError: unknown;
  const child = (context.launch ?? directLauncher)(prepared.file, prepared.args, {cwd: prepared.cwd ?? cwd, env: prepared.env, ...prepared.unconfined ? {unconfined: true} : {}, ...stdin !== undefined && {stdin: 'pipe'}, onStderr: chunk => err.push(chunk), onStdout: chunk => {
    size += chunk.length;
    if (streamError || overflow || stoppedEarly) return;
    if (!stdout && size > SEARCH_BUFFER_BYTES) {
      overflow = true;
      child.kill('SIGKILL');
    } else if (stdout) {
      try {
        stdout(chunk, () => {
          stoppedEarly = true;
          child.kill('SIGKILL');
        });
      } catch (error) {
        streamError = error;
        child.kill('SIGKILL');
      }
    } else out.push(chunk);
  }});
  if (stdin !== undefined) {
    child.stdin!.on('error', () => {});
    child.stdin!.end(stdin);
  }
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, SEARCH_TIMEOUT_MS);
  const onAbort = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', onAbort, {once: true});
  let ended: {exitCode: number | null};
  try {
    ended = await child.done;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && path.basename(file) === 'rg') throw new Error('ripgrep is not available here: search with bash instead (grep -rn, find).');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  signal?.throwIfAborted();
  if (timedOut) throw new Error(`The search took longer than ${SEARCH_TIMEOUT_MS / 1000} s and was stopped: narrow the path or pattern.`);
  if (streamError) throw streamError;
  if (overflow) throw new Error(`The search printed more than ${SEARCH_BUFFER_BYTES / 1024 / 1024} MB and was stopped: narrow the path or pattern.`);
  const output = Buffer.concat(out).toString('utf8'), errors = Buffer.concat(err).toString('utf8').trim();
  if (stoppedEarly || ended.exitCode === 0 || (ended.exitCode === 1 && !errors)) return {output, unread: ''};
  if (size > 0 && (ended.exitCode === 2 && path.basename(file) === 'rg' || ended.exitCode === 1 && partialListing)) {
    const paths = errors.split('\n').map(line => line.match(/^(?:rg|find): (.+?): /)?.[1]).filter((found): found is string => !!found);
    const named = paths.slice(0, 5).join(', '), more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
    return {output, unread: paths.length ? `\n\n[Some paths could not be read: ${named}${more}.]` : ''};
  }
  throw new Error(errors || `${path.basename(file)} failed with exit code ${ended.exitCode}.`);
}

const displayPath = (entry: string) => /[\r\n]/.test(entry) ? JSON.stringify(entry) : entry;

function formatPaths(context: SearchContext, entries: string[], limit: number): string {
  const shown = entries.slice(0, limit).map(displayPath).join('\n'), head = truncateHead(shown);
  if (!head.truncated && entries.length <= limit) return shown;
  const write = context.write ?? (work => work());
  const file = write(() => writeNewSessionTmpFile(context.taskDir, `fd-${Date.now()}-${process.pid}.txt`, entries.map(displayPath).join('\n')));
  return `${head.content}\n\n[Showing ${head.outputLines} of ${entries.length} lines. The full output is in tmp/${path.basename(file)}; read it with read_file and offset/limit.]`;
}

const caseFlag = (sensitive?: boolean) => sensitive === true ? '--case-sensitive' : sensitive === false ? '--ignore-case' : '--smart-case';

export type RgInput = {
  pattern: string;
  path?: string;
  glob?: string;
  file_type?: string;
  case_sensitive?: boolean;
  fixed_strings?: boolean;
  hidden?: boolean;
  context?: number;
  limit?: number;
  files_with_matches?: boolean;
  count?: boolean;
  multiline?: boolean;
  max_matches?: number;
};
/** Ripgrep's file headings end in NUL. Numbered lines and context follow, with a blank line before the next file. */
function rgOutput(context: SearchContext, limit: number, maxMatches?: number) {
  const preview: string[] = [], buffered: Buffer[] = [], line = Buffer.allocUnsafe(MAX_BYTES);
  let file: {file: string; fd: number} | undefined, heading = true, lineBytes = 0, previewBytes = 0, bufferBytes = 0;
  let matches = 0, fileMatches = 0, totalLines = 0, shownMatches = 0, omitted = false, capped = false;
  const write = context.write ?? (work => work());

  const finishLine = (stop?: () => void) => {
    if (capped) {
      lineBytes = 0;
      return;
    }
    totalLines++;
    const separator = !heading && lineBytes === 0;
    // The program writes a decimal line number followed by : for a match or - for context.
    const match = !heading && /^[0-9]+:/.test(line.toString('ascii', 0, Math.min(lineBytes, 24)));
    if (heading) fileMatches = 0;
    if (match) {
      if (maxMatches !== undefined && matches >= maxMatches) {
        capped = true;
        stop?.();
        lineBytes = 0;
        return;
      }
      matches++;
      fileMatches++;
    }
    const label = !separator && (heading || fileMatches <= limit) ? lineBytes : 0;
    if (preview.length < MAX_LINES && previewBytes + label + 1 <= MAX_BYTES && (separator || label > 0)) {
      const shown = line.toString('utf8', 0, label);
      const text = heading ? displayPath(shown) : shown;
      preview.push(text);
      previewBytes += Buffer.byteLength(text) + 1;
      if (match) shownMatches++;
    } else omitted = true;
    heading = separator;
    lineBytes = 0;
  };

  const store = (chunk: Buffer) => {
    if (capped) return;
    bufferBytes += chunk.length;
    if (!file && !omitted && bufferBytes <= MAX_BYTES) {
      buffered.push(chunk);
      return;
    }
    if (!file) {
      file = write(() => openNewSessionTmpFile(context.taskDir, `rg-${Date.now()}-${process.pid}.txt`));
      for (const piece of buffered) writeBytes(file.fd, piece);
      buffered.length = 0;
    }
    writeBytes(file.fd, chunk);
  };

  return {
    push(bytes: Buffer, stop: () => void) {
      if (capped) return;
      const chunk = Buffer.from(bytes);
      for (let at = 0; at < chunk.length;) {
        const end = chunk.indexOf(heading ? 0 : 10, at);
        const available = (end === -1 ? chunk.length : end) - at;
        if (lineBytes < line.length) chunk.copy(line, lineBytes, at, at + Math.min(available, line.length - lineBytes));
        lineBytes += available;
        if (end === -1) break;
        chunk[end] = 10;
        finishLine(stop);
        if (capped) break;
        at = end + 1;
      }
      store(chunk);
    },
    finish() {
      if (lineBytes && !capped) finishLine();
      while (preview.at(-1) === '') preview.pop();
      // Drop a trailing dangling file heading if we stopped at the global cap before any match in that file.
      if (capped && preview.length && !/^[0-9]+[:-]/.test(preview.at(-1)!)) {
        preview.pop();
        while (preview.at(-1) === '') preview.pop();
      }
      const body = preview.join('\n');
      const notes: string[] = [];
      if (capped) {
        notes.push(`[Stopped after ${matches} matches (max_matches=${maxMatches}). Narrow the path/pattern or raise max_matches to see more.]`);
      } else if (file) {
        notes.push(`[Showing ${shownMatches} of ${matches} matching lines (${preview.length} of ${totalLines} output lines). The full output is in tmp/${path.basename(file.file)}; read it with read_file and offset/limit.]`);
      }
      return {matches, capped, text: [body, ...notes].filter(Boolean).join('\n\n')};
    },
    close() { if (file) closeSync(file.fd); },
  };
}

function writeBytes(fd: number, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset);
}

export function rgTool(context: SearchContext) {
  return async (_toolCallId: string, input: RgInput, signal?: AbortSignal) => {
    const {cwd, target} = searchRoot(context, input.path);
    const commonArgs = [
      caseFlag(input.case_sensitive),
      ...input.fixed_strings ? ['--fixed-strings'] : [],
      ...input.hidden ? ['--hidden'] : [],
      ...input.multiline ? ['--multiline'] : [],
      ...input.glob ? ['--glob', input.glob] : [],
      ...input.file_type ? ['--type', input.file_type] : [],
    ];
    const maxMatches = input.max_matches === undefined ? undefined : Math.max(1, Math.trunc(input.max_matches));

    if (input.files_with_matches) {
      const found = await runRg(context, ['--files-with-matches', '--null', ...commonArgs, '--regexp', input.pattern], cwd, target, signal);
      const files = found.output.split('\0').filter(Boolean);
      if (!files.length) return {content: [{type: 'text' as const, text: `No matches found${found.unread}`}], details: {lines: 0, files: 0}};
      const limit = maxMatches ?? (input.limit !== undefined ? Math.max(1, Math.trunc(input.limit)) : FD_DEFAULT_LIMIT);
      const textOut = formatPaths(context, files, limit);
      return {content: [{type: 'text' as const, text: textOut + found.unread}], details: {lines: files.length, files: files.length}};
    }

    if (input.count) {
      const found = await runRg(context, ['--count', '--with-filename', '--null', ...commonArgs, '--regexp', input.pattern], cwd, target, signal);
      const rows = found.output.split('\n').filter(Boolean).map(raw => {
        const nul = raw.indexOf('\0');
        if (nul === -1) return {file: raw, count: 0, line: raw};
        const file = raw.slice(0, nul), count = Number.parseInt(raw.slice(nul + 1), 10) || 0;
        return {file, count, line: `${displayPath(file)}: ${count}`};
      });
      if (!rows.length) return {content: [{type: 'text' as const, text: `No matches found${found.unread}`}], details: {lines: 0, files: 0}};
      const total = rows.reduce((sum, row) => sum + row.count, 0);
      const limit = maxMatches ?? (input.limit !== undefined ? Math.max(1, Math.trunc(input.limit)) : FD_DEFAULT_LIMIT);
      const lines = rows.map(row => row.line);
      const shown = lines.slice(0, limit).join('\n'), head = truncateHead(shown);
      let body = head.content;
      if (head.truncated || lines.length > limit) {
        const write = context.write ?? (work => work());
        const file = write(() => writeNewSessionTmpFile(context.taskDir, `rg-count-${Date.now()}-${process.pid}.txt`, lines.join('\n')));
        body = `${head.content}\n\n[Showing ${head.outputLines} of ${lines.length} files (${total} total matches). The full output is in tmp/${path.basename(file)}; read it with read_file and offset/limit.]`;
      }
      return {content: [{type: 'text' as const, text: body + found.unread}], details: {lines: total, files: rows.length}};
    }

    const output = rgOutput(context, Math.max(1, Math.trunc(input.limit ?? RG_DEFAULT_COUNT)), maxMatches);
    try {
      const found = await runRg(context, ['--line-number', '--heading', '--with-filename', '--null', ...commonArgs,
        ...input.context === undefined ? [] : [`--context=${clamp(input.context, 0, RG_MAX_CONTEXT)}`],
        '--regexp', input.pattern], cwd, target, signal, {stdout: output.push});
      const {matches, capped, text} = output.finish();
      return {content: [{type: 'text' as const, text: (text || 'No matches found') + found.unread}], details: {lines: matches, ...capped ? {capped: true} : {}}};
    } finally {
      output.close();
    }
  };
}

/** A name glob as a regular expression: `*`, `?`, character classes, `{a,b}`, and `**` (a leading `**\/` matches any
 * folders, or none). An unclosed `{` is an error. */
export function globPattern(glob: string): RegExp {
  let source = '', depth = 0;
  for (let at = 0; at < glob.length; at++) {
    const char = glob[at]!;
    if (glob.startsWith('**/', at)) {
      source += '(?:.*/)?';
      at += 2;
    } else if (glob.startsWith('**', at)) {
      source += '.*';
      at += 1;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '[') {
      const end = glob.indexOf(']', at + 2);
      if (end === -1) source += '\\[';
      else {
        const inner = glob.slice(at + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\');
        source += `[${inner}]`;
        at = end;
      }
    } else if (char === '{') {
      depth++;
      source += '(?:';
    } else if (char === '}' && depth) {
      depth--;
      source += ')';
    } else if (char === ',' && depth) source += '|';
    else if (char === '\\' && at + 1 < glob.length) source += `\\${glob[++at]}`;
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (depth) throw new Error(`Invalid glob "${glob}": an unclosed {.`);
  return new RegExp(`^${source}$`);
}

export type FdInput = {pattern?: string; path?: string; glob?: boolean; type?: 'file' | 'directory'; extension?: string; hidden?: boolean; max_depth?: number; limit?: number; sort?: 'mtime' | 'name'};

const DIRECTORY_IGNORE_NAMES = ['.rgignore', '.ignore'] as const;
const RULE_PATH = 'ignore:', REPOSITORY_PATH = 'repository:', GITIGNORE_PATH = 'gitignore:';
const MTIME_SORT_MAX_ENTRIES = 10_000;
const MTIME_BATCH_EPSILON_MS = 200;

/** Reads `.rgignore`/`.ignore` locally in Node (avoiding an extra `rg --json` subprocess); uses `rg` only on SSH hosts. */
async function directoryRules(context: SearchContext, files: string[], cwd: string, signal?: AbortSignal) {
  const rules = new Map<string, Ignore>();
  if (!files.length) return rules;
  if (!context.onHost) {
    for (const file of files) {
      try {
        const text = readFileSync(file, 'utf8');
        rules.set(file, ignore({ignorecase: false}).add(text));
      } catch {
        // Unreadable ignore file is skipped cleanly (matching sandboxed read fallback).
      }
    }
    return rules;
  }
  const rg = context.rg();
  if (!rg) throw new Error('ripgrep is not available here: search with bash instead (grep -rn, find).');
  // Batch explicit paths below argv limits without revisiting directories for each rule file.
  let batch: string[] = [], bytes = 0;
  const readBatch = async () => {
    const output = await runSearch(context, rg, ['--no-config', '--no-ignore', '--text', '--json', '--regexp', '^', '--', ...batch], cwd, signal);
    for (const record of output.output.split('\n')) {
      if (!record) continue;
      const parsed = JSON.parse(record) as {type: string; data: {path?: {text?: string; bytes?: string}; lines?: {text?: string; bytes?: string}}};
      if (parsed.type !== 'match' || !parsed.data.path || !parsed.data.lines) continue;
      const decode = (value: {text?: string; bytes?: string}) => value.text ?? Buffer.from(value.bytes ?? '', 'base64').toString('utf8');
      const file = decode(parsed.data.path);
      if (!rules.has(file)) rules.set(file, ignore({ignorecase: false}));
      rules.get(file)!.add(decode(parsed.data.lines));
    }
  };
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1;
    if (batch.length && bytes + size > 96 * 1024) { await readBatch(); batch = []; bytes = 0; }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) await readBatch();
  return rules;
}

/** True when a local git repo may have ignore rules (`.gitignore`, non-empty `.git/info/exclude`, or global gitignore). */
function repoMayHaveGitIgnore(repository: string, sawGitIgnore: boolean): boolean {
  if (sawGitIgnore) return true;
  if (existsSync(path.join(repository, '.gitignore'))) return true;
  try {
    const exclude = readFileSync(path.join(repository, '.git', 'info', 'exclude'), 'utf8');
    if (exclude.split('\n').some(line => { const trimmed = line.trim(); return trimmed.length > 0 && !trimmed.startsWith('#'); })) return true;
  } catch { /* no readable info/exclude */ }
  const home = process.env.HOME;
  if (home && (existsSync(path.join(home, '.config', 'git', 'ignore')) || existsSync(path.join(home, '.gitignore')))) return true;
  return false;
}

async function directories(context: SearchContext, cwd: string, target: string, hidden: boolean | undefined, depth: number | undefined, signal?: AbortSignal): Promise<{entries: string[]; unread: string}> {
  const root = path.resolve(cwd, target || '.'), ancestors = [];
  for (let folder = root; ; folder = path.dirname(folder)) {
    ancestors.push(folder);
    if (folder === path.dirname(folder)) break;
  }
  // Include ignore rules above an explicit search root. Uses PATH-resolved `find`/`printf`/`git` so non-FHS SSH hosts work.
  const listing = await runSearch(context, '/bin/sh', ['-c', `
    while [ "$1" != -- ]; do
      for name in .rgignore .ignore; do
        [ ! -f "$1/$name" ] || printf 'ignore:%s\\0' "\${1%/}/$name"
      done
      [ ! -f "$1/.gitignore" ] || printf 'gitignore:%s\\0' "\${1%/}/.gitignore"
      [ ! -e "$1/.git" ] || printf 'repository:%s\\0' "\${1%/}"
      shift
    done
    shift
    exec find -H "$@"
  `, 'aux-directory-search', ...ancestors, '--', root, '-mindepth', '1', ...depth === undefined ? [] : ['-maxdepth', String(depth)],
  '-name', '.git', '-exec', 'printf', 'repository:%s\\0', '{}', '+', ...(hidden ? ['-type', 'd', '-print0'] : ['-prune']), '-o',
  '-type', 'f', '(', '-name', '.rgignore', '-o', '-name', '.ignore', ')', '-exec', 'printf', 'ignore:%s\\0', '{}', '+', '-o',
  '-type', 'f', '-name', '.gitignore', '-exec', 'printf', 'gitignore:%s\\0', '{}', '+', '-o',
  ...hidden ? [] : ['-name', '.*', '-prune', '-o'], '-type', 'd', '-print0'], cwd, signal, {partialListing: true});
  const entries = listing.output.split('\0').filter(Boolean);
  const candidates = entries.filter(item => path.isAbsolute(item)).sort();
  const roots = new Set(entries.filter(item => item.startsWith(REPOSITORY_PATH)).map(item => {
    const folder = item.slice(REPOSITORY_PATH.length);
    return path.basename(folder) === '.git' ? path.dirname(folder) : folder || '/';
  }));
  const sawGitIgnore = entries.some(item => item.startsWith(GITIGNORE_PATH));
  const files = [...new Set(entries.filter(item => item.startsWith(RULE_PATH)).map(item => item.slice(RULE_PATH.length)))];
  const byRepository = new Map<string, string[]>();
  for (const candidate of candidates) {
    for (let folder = path.dirname(candidate); ; folder = path.dirname(folder)) {
      if (roots.has(folder)) {
        const paths = byRepository.get(folder) ?? [];
        paths.push(path.relative(folder, candidate) + '/');
        byRepository.set(folder, paths);
        break;
      }
      if (folder === path.dirname(folder)) break;
    }
  }

  const [rules, checks] = await Promise.all([
    directoryRules(context, files, cwd, signal),
    Promise.all([...byRepository].map(async ([repository, paths]) => {
      if (!paths.length) return [];
      if (!context.onHost && !repoMayHaveGitIgnore(repository, sawGitIgnore)) return [];
      const checked = await runSearch(context, 'git', ['-C', repository, '-c', 'core.ignoreCase=false', 'check-ignore', '--no-index', '--stdin', '-z'], cwd, signal, {stdin: paths.join('\0') + '\0'});
      return checked.output.split('\0').filter(Boolean).map(relative => path.resolve(repository, relative));
    })),
  ]);
  const excluded = new Set(checks.flat()), blocked = new Set<string>();
  // The nearest rule of a kind wins. Ripgrep gives .rgignore precedence over .ignore, then Git.
  const ignoredByDotFile = (candidate: string) => {
    for (const name of DIRECTORY_IGNORE_NAMES) {
      for (let folder = path.dirname(candidate); ; folder = path.dirname(folder)) {
        const match = rules.get(path.join(folder, name))?.test(path.relative(folder, candidate) + '/');
        if (match?.ignored || match?.unignored) return match.ignored;
        if (folder === path.dirname(folder)) break;
      }
    }
    return undefined;
  };
  const shown = candidates.flatMap(candidate => {
    if (blocked.has(path.dirname(candidate)) || (ignoredByDotFile(candidate) ?? excluded.has(candidate))) {
      blocked.add(candidate);
      return [];
    }
    return [(path.isAbsolute(target) ? candidate : path.relative(cwd, candidate)) + '/'];
  });
  return {entries: shown, unread: listing.unread};
}

function sortFdEntries(entries: string[], cwd: string, sortMode: 'mtime' | 'name', onHost?: boolean): string[] {
  const lex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  if (sortMode === 'name' || onHost || entries.length > MTIME_SORT_MAX_ENTRIES) {
    return entries.sort(lex);
  }
  const stamped: Array<{entry: string; mtimeMs: number}> = [];
  let minMtime = Infinity, maxMtime = -Infinity;
  for (const entry of entries) {
    const bare = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    const full = path.isAbsolute(bare) ? bare : path.resolve(cwd, bare);
    const mtimeMs = statSync(full, {throwIfNoEntry: false})?.mtimeMs ?? 0;
    if (mtimeMs > 0) {
      if (mtimeMs < minMtime) minMtime = mtimeMs;
      if (mtimeMs > maxMtime) maxMtime = mtimeMs;
    }
    stamped.push({entry, mtimeMs});
  }
  // When all entries share essentially the same creation timestamp (e.g. fresh checkout/fixtures), keep deterministic name order.
  if (maxMtime <= minMtime + MTIME_BATCH_EPSILON_MS) {
    return entries.sort(lex);
  }
  stamped.sort((a, b) => (b.mtimeMs - a.mtimeMs) || lex(a.entry, b.entry));
  return stamped.map(item => item.entry);
}

export function fdTool(context: SearchContext) {
  return async (_toolCallId: string, input: FdInput, signal?: AbortSignal) => {
    const {cwd, target} = searchRoot(context, input.path);
    const maxDepth = input.max_depth === undefined ? undefined : Math.max(1, Math.trunc(input.max_depth)), filesOnly = input.type === 'file' || !!input.extension;
    const [listed, folders] = await Promise.all([
      input.type === 'directory' ? Promise.resolve({output: '', unread: ''}) : runRg(context, ['--files', '--null',
        ...input.hidden ? ['--hidden'] : [], ...maxDepth === undefined ? [] : [`--max-depth=${maxDepth}`]], cwd, target, signal),
      filesOnly ? Promise.resolve({entries: [], unread: ''}) : directories(context, cwd, target, input.hidden, maxDepth, signal),
    ]);
    const entries = [...listed.output.split('\0').filter(Boolean), ...folders.entries], unread = listed.unread + folders.unread;
    const extension = input.extension && `.${input.extension.replace(/^\.+/, '')}`;
    const candidates = entries.filter(entry => !extension || entry.endsWith(extension));
    // A pattern matches the entry's name; a glob with a `/` matches its path below the search folder.
    const matcher = input.pattern === undefined || input.pattern === '' ? undefined : input.glob ? globPattern(input.pattern) : new RegExp(input.pattern);
    const matched = matcher ? candidates.filter(entry => {
      const bare = entry.replace(/\/$/, '');
      return matcher.test(input.glob && input.pattern!.includes('/') ? path.relative(target || '.', bare).split(path.sep).join('/') : path.basename(bare));
    }) : candidates;
    if (!matched.length) return {content: [{type: 'text' as const, text: `No files found${unread}`}], details: {count: 0}};
    const sorted = sortFdEntries(matched, cwd, input.sort ?? 'mtime', context.onHost);
    const limit = Math.max(1, Math.trunc(input.limit ?? FD_DEFAULT_LIMIT));
    return {content: [{type: 'text' as const, text: formatPaths(context, sorted, limit) + unread}], details: {count: sorted.length}};
  };
}

export function findRipgrep(taskHome: string): string | undefined {
  const runtime = path.join(taskHome, 'runtime', 'bin', 'rg');
  if (existsSync(runtime)) return runtime;
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) if (folder && existsSync(path.join(folder, 'rg'))) return path.join(folder, 'rg');
  return undefined;
}
