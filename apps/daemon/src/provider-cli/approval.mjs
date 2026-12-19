/* See THIRD_PARTY.md for applicable source credits. */
import {readFileSync, statSync} from 'node:fs';
import path from 'node:path';

export const OPTIONS = Object.freeze(['once', 'always-for-this-chat', 'decline', 'cancel', 'reply']);
export const MAX_PREVIEW = 256 * 1024;

const bounded = text => typeof text === 'string' && text.length > MAX_PREVIEW ? undefined : text;
/** A file's current text for a preview: null when it doesn't exist, undefined when it can't be shown. */
function current(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_PREVIEW) return undefined;
    return readFileSync(file, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}
const resolve = (file, cwd) => typeof file === 'string' && file ? (path.isAbsolute(file) || !cwd ? file : path.resolve(cwd, file)) : file;
/** One change with its texts, or the change marked truncated when either is too large to show. */
export function change(pathname, oldText, newText, extra = {}) {
  const before = oldText === null ? null : bounded(oldText), after = bounded(newText);
  const shown = (oldText === null || before !== undefined) && after !== undefined;
  return {path: pathname, kind: oldText === null ? 'add' : 'update', ...extra, ...(shown ? {oldText: before, newText: after} : {truncated: true})};
}

/** Claude Code's Edit, MultiEdit and Write inputs as changes: the whole file before and after. */
export function claudeChanges(tool, input = {}, cwd) {
  const file = resolve(input.file_path ?? input.notebook_path, cwd);
  if (!file) return [];
  const before = current(file);
  if (tool === 'Write') return [change(file, before ?? null, String(input.content ?? ''))];
  const edits = tool === 'MultiEdit' ? input.edits ?? [] : tool === 'Edit' ? [input] : [];
  if (!edits.length || typeof before !== 'string') return edits.length ? [{path: file, kind: before === null ? 'add' : 'update', truncated: true}] : [];
  let after = before;
  for (const edit of edits) {
    const from = String(edit.old_string ?? ''), to = String(edit.new_string ?? '');
    after = edit.replace_all ? after.split(from).join(to) : after.replace(from, () => to);
  }
  return [change(file, before, after)];
}

/** Codex's fileChange item changes ({path, kind: {type, move_path?}, diff}) as Aux changes: its own diffs. */
export const codexChanges = (changes = []) => changes.filter(entry => entry?.path).map(entry => {
  const type = entry.kind?.type ?? entry.kind;
  const movePath = entry.kind?.move_path ?? entry.move_path;
  const diff = bounded(entry.diff);
  return {path: entry.path, kind: movePath ? 'move' : type === 'add' || type === 'delete' ? type : 'update', ...(movePath ? {movePath} : {}),
    ...(diff !== undefined ? {diff} : {truncated: true})};
});

/** An ACP tool call's diff content ({type: 'diff', path, oldText, newText}) as Aux changes. */
export const acpChanges = (content = []) => (Array.isArray(content) ? content : []).filter(part => part?.type === 'diff' && part.path)
  .map(part => change(part.path, part.oldText ?? null, String(part.newText ?? '')));

/** The payload the card renders (see the contract above). */
export function payload(request, product) {
  const entries = {
    command: request.kind === 'command' ? request.command : undefined, cwd: request.cwd,
    changes: request.changes?.length ? request.changes : undefined, patterns: request.patterns?.length ? request.patterns : undefined, reason: request.reason,
  };
  return {source: 'cli', product, kind: request.kind, ...Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined)), options: [...OPTIONS]};
}

/** A shell command split into its simple commands (`a && b | c; d`), each as words, quotes kept together; null when
 * it holds what Aux won't read as plain words: command substitution, process substitution, a here-document, a
 * subshell or a background job. Redirections are kept as words for readOnlyCommand to judge. */
export function commandParts(command) {
  const text = String(command ?? '');
  if (/`|\$\(|<\(|>\(|<<|(?:^|[\s;&|])\(/.test(text)) return null;
  const parts = [[]];
  let word = '', quote = null, started = false;
  const end = () => { if (started) parts.at(-1).push(word); word = ''; started = false; };
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote) { if (character === quote) quote = null; else if (character === '\\' && quote === '"') word += text[++index] ?? ''; else word += character; continue; }
    if (character === "'" || character === '"') { quote = character; started = true; continue; }
    if (character === '\\') { word += text[++index] ?? ''; started = true; continue; }
    if (/\s/.test(character)) { end(); continue; }
    if (character === ';' || character === '|' || character === '&') {
      end();
      if (character === '&' && text[index + 1] !== '&' && text[index - 1] !== '&' && text[index - 1] !== '>') return null;
      if (text[index + 1] === character) index++;
      parts.push([]);
      continue;
    }
    word += character;
    started = true;
  }
  if (quote) return null;
  end();
  return parts.filter(part => part.length);
}

/** Programs that only read, whatever their arguments (but those READ_ONLY_FLAGS refuses). Scripting tools (sed, awk)
 * and pagers are not among them: their scripts can write and run commands. */
const READING = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf', 'rg', 'grep', 'egrep', 'fgrep', 'fd', 'find', 'tree', 'stat', 'file',
  'du', 'df', 'which', 'whereis', 'type', 'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm', 'nl',
  'date', 'uname', 'whoami', 'id', 'printenv', 'true', 'false', 'test', 'jq', 'yq', 'column', 'shasum', 'md5', 'sha256sum',
  'od', 'hexdump', 'strings', 'otool', 'lipo', 'sw_vers', 'uptime', 'ps', 'lsof', 'env']);
/** Arguments that turn a reading program into one that writes or runs something. */
const READ_ONLY_FLAGS = Object.freeze({find: /^-(?:exec|execdir|ok|okdir|delete|fprint\S*|fls)$/, fd: /^(?:-x|--exec|-X|--exec-batch)$/,
  sort: /^-o\S*$|^--output/, tree: /^-o$/, rg: /^--pre$/, yq: /^-i$|^--inplace$/});
/** Subcommands that only read, for programs whose first word decides. */
const READING_SUBCOMMANDS = Object.freeze({
  git: new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'shortlog', 'grep', 'cat-file', 'reflog', 'whatchanged', 'merge-base', 'name-rev', 'for-each-ref', 'count-objects', 'version', 'help']),
  npm: new Set(['ls', 'list', 'view', 'outdated', 'why', 'help', 'root', 'prefix', 'search']),
  pnpm: new Set(['ls', 'list', 'why', 'outdated', 'root', 'help']),
  yarn: new Set(['list', 'why', 'info', 'outdated']),
  cargo: new Set(['tree', 'metadata', 'search', 'version']),
  go: new Set(['list', 'version', 'doc']),
  brew: new Set(['list', 'info', 'search', 'outdated', 'deps', 'config', '--version']),
  gh: new Set(['status']),
  docker: new Set(['ps', 'images', 'inspect', 'logs', 'version', 'info']),
  kubectl: new Set(['get', 'describe', 'logs', 'version']),
  xcodebuild: new Set(['-list', '-version', '-showsdks']),
  swift: new Set(['--version']),
  node: new Set(['--version', '-v']),
  python3: new Set(['--version', '-V']),
});
/** Git subcommands that read when given only reading flags (`git branch` lists; `git branch x` makes one). */
const GIT_LISTING = Object.freeze({branch: /^-(?:a|r|v|vv|l|-list|-all|-remotes|-contains|-merged|-no-merged|-show-current)$/, tag: /^-(?:l|-list|n\d*)$/,
  remote: /^-v$|^show$|^get-url$/, stash: /^list$|^show$/, config: /^--get\S*$|^--list$|^-l$/, worktree: /^list$/});
/** A redirection that writes nothing: a stream joined to another, or sent to /dev/null. */
const HARMLESS_REDIRECT = /^\d?>&\d$|^&?\d?>{1,2}\/dev\/null$|^<\S+$|^\d?<$/;

/** Whether every part of a shell command only reads: an exact program Aux knows reads, with no argument that makes it
 * write or run something, and no redirection but one into /dev/null or between streams. Anything Aux can't read as
 * such (a script, a subshell, an unknown program) is not. */
export function readOnlyCommand(command) {
  const parts = commandParts(command);
  if (!parts?.length) return false;
  return parts.every(words => {
    if (words.some(word => /^\d?>|^&>|^>/.test(word) && !HARMLESS_REDIRECT.test(word))) return false;
    const args = words.filter(word => !HARMLESS_REDIRECT.test(word));
    const [program, ...rest] = args, name = path.basename(program ?? '');
    if (/^\w+=/.test(program ?? '')) return false;
    if (READING.has(name)) return !rest.some(arg => READ_ONLY_FLAGS[name]?.test(arg)) && !(name === 'env' && rest.length);
    if (name === 'git') {
      // Git's own options come before the subcommand: `-C <folder>` reads elsewhere; `-c` and the path overrides can run
      // other programs, so they don't count as reading.
      let at = 0;
      for (; at < rest.length && rest[at].startsWith('-'); at++) {
        if (rest[at] === '-C') at++;
        else if (/^-c$|^--(?:exec-path|git-dir|work-tree|config-env)/.test(rest[at])) return false;
      }
      const sub = rest[at], after = rest.slice(at + 1);
      if (READING_SUBCOMMANDS.git.has(sub)) return !after.some(arg => /^--output|^-o$|^--ext-diff$/.test(arg));
      return !!GIT_LISTING[sub] && after.every(arg => GIT_LISTING[sub].test(arg));
    }
    return !!READING_SUBCOMMANDS[name]?.has(rest[0]);
  });
}

/** What "always for this chat" remembers. A command by what it runs (each part's program, and its subcommand where
 * the program has them: `git commit`, `npm run`) in its folder, so "always" for `npm test` covers the next `npm test
 * -- --watch` there but never `npm publish`; a fetch by its site; a tool of the CLI's own by its name; a read by its
 * path; a file change by its files (the card says so), since no two edits are the same text. */
const SUBCOMMANDS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo', 'go', 'brew', 'gh', 'docker', 'kubectl', 'swift', 'xcodebuild', 'make',
  'pip', 'pip3', 'uv', 'poetry', 'deno', 'dotnet', 'mvn', 'gradle', 'bundle', 'rails', 'terraform', 'vercel', 'wrangler', 'fly', 'aws', 'gcloud']);
export function commandScope(command) {
  const parts = commandParts(command);
  if (!parts) return String(command ?? '');
  return parts.map(words => {
    const [program = '', ...rest] = words.filter(word => !/^\w+=/.test(word)), name = path.basename(program);
    const sub = SUBCOMMANDS.has(name) ? rest.find(arg => !arg.startsWith('-')) : undefined;
    return sub ? `${name} ${sub}` : name;
  }).join(' · ');
}
const originOf = url => { try { return new URL(url).origin; } catch { return url ?? null; } };
export const approvalKey = request => JSON.stringify([request.kind, request.kind === 'tool' ? request.name ?? null : null,
  request.kind === 'command' ? commandScope(request.command) : null, request.cwd ?? null,
  request.kind === 'read' ? request.path ?? null : null, request.kind === 'fetch' ? originOf(request.url) : null,
  (request.changes ?? []).map(entry => entry.path), request.kind === 'read' ? request.patterns ?? null : null,
  request.kind === 'write' && !request.changes?.length ? request.path ?? null : null]);

/** The session's verdict as the CLI's answer: {allow, reason?, always?, cancel?, reply?}. */
export function answerOf(verdict) {
  if (!verdict?.block) return {allow: true, ...(verdict?.decision === 'always-for-this-chat' ? {always: true} : {})};
  const reason = verdict.reason || undefined;
  if (verdict.decision === 'cancel') return {allow: false, cancel: true, reason: reason ?? 'The user stopped the turn.'};
  if (verdict.decision === 'reply' && typeof verdict.message === 'string' && verdict.message.trim())
    return {allow: false, reply: verdict.message.trim(), reason: verdict.message.trim()};
  return {allow: false, ...(reason ? {reason} : {})};
}
