import {createHash} from 'node:crypto';
import {git, ok} from './code-git.mjs';

const SHA = /^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/i;
const MAX_MATCHES = 100;

function remoteRepository(value) {
  const url = URL.parse(value);
  if (url && ['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return `${url.host}/${url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')}`.toLowerCase();
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(value);
  return scp ? `${scp[1]}/${scp[2].replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')}`.toLowerCase() : null;
}

async function revisionOf(root, input, refuse) {
  const revision = input.trim();
  if (SHA.test(revision)) return revision;
  const url = URL.parse(revision), match = url && /^\/([^/]+)\/([^/]+)\/commit\/([^/]+)\/?$/.exec(url.pathname);
  if (!url || url.protocol !== 'https:' || url.username || url.password || !match || !SHA.test(match[3])) throw refuse('BAD_REQUEST', 'Paste a commit hash or a GitHub commit link.');
  const expected = `${url.host}/${match[1]}/${match[2]}`.toLowerCase();
  const remotes = (await ok(root, ['remote', '-v'])).split('\n').map(line => /^\S+\s+(\S+)\s+\(fetch\)$/.exec(line)?.[1]).filter(Boolean);
  if (!remotes.some(remote => remoteRepository(remote) === expected)) throw refuse('PRECONDITION_FAILED', 'That commit link belongs to a different repository.');
  return match[3];
}

/** The comparison of a local commit with its first parent (or the empty tree for the root). */
export async function commitComparison(root, input, refuse) {
  const revision = await revisionOf(root, input, refuse);
  const resolved = await git(root, ['rev-parse', '--verify', '-q', `${revision}^{commit}`]);
  const hash = resolved.stdout.trim();
  if (resolved.code !== 0 || !SHA.test(hash) || !hash.toLowerCase().startsWith(revision.toLowerCase())) throw refuse('NOT_FOUND', 'That commit is unavailable in this checkout. Fetch it in Git, then try again.');
  const [object, details] = await Promise.all([ok(root, ['cat-file', 'commit', hash]),
    ok(root, ['-c', 'log.showSignature=false', 'show', '--no-notes', '-s', '--format=%s%x00%an', hash])]);
  const [subject = '', author = ''] = details.trimEnd().split('\0');
  const headers = object.slice(0, object.indexOf('\n\n'));
  const parent = /^parent ([a-f0-9]+)$/m.exec(headers)?.[1] ?? null;
  if (parent && (await git(root, ['cat-file', '-e', `${parent}^{commit}`])).code !== 0) throw refuse('NOT_FOUND', 'Fetch the commit’s first parent in Git, then try again.');
  const from = parent ?? (await ok(root, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  return {from, to: hash, commit: {hash, parent, subject, author}};
}

function grepLines(output, revision, paths, side, query) {
  const rows = [];
  for (let at = 0; at < output.length;) {
    const a = output.indexOf('\0', at);
    if (a < 0) break;
    const b = output.indexOf('\0', a + 1);
    if (b < 0) break;
    const end = output.indexOf('\n', b + 1);
    const reported = output.slice(at + revision.length + 1, a), line = Number(output.slice(a + 1, b));
    const content = output.slice(b + 1, end === -1 ? undefined : end);
    at = end === -1 ? output.length : end + 1;
    const path = paths.get(reported);
    if (!path || !Number.isSafeInteger(line) || line < 1) continue;
    const found = content.toLowerCase().indexOf(query.toLowerCase()), start = Math.max(0, found - 55);
    rows.push({path, line, side, snippet: `${start ? '…' : ''}${content.slice(start, start + 174)}${content.length > start + 174 ? '…' : ''}`,
      digest: createHash('sha256').update(content).digest('hex')});
  }
  return rows;
}

/** Literal, case-insensitive search of both trees, scoped to the changed files even if their hunks are folded. */
export async function searchComparison(root, {from, to}, files, query, refuse) {
  const wanted = query.trim();
  if (!wanted || /[\x00\r\n]/.test(wanted)) throw refuse('BAD_REQUEST', 'Enter a single line to search the diff.');
  const rows = [], seen = new Set();
  const grep = async (revision, paths, side) => {
    if (!paths.size) return [];
    const result = await git(root, ['-c', 'grep.patternType=fixed', 'grep', '-F', '-i', '-n', '-I', '-z', '-m', String(MAX_MATCHES + 1), '-e', wanted, revision,
      '--', ...[...paths.keys()].map(path => `:(literal)${path}`)]);
    if (result.code !== 0 && result.code !== 1) throw refuse('PRECONDITION_FAILED', 'The diff could not be searched. Try a more specific term.');
    return grepLines(result.stdout, revision, paths, side, wanted);
  };
  for (let at = 0; at < files.length; at += 64) {
    const chunk = files.slice(at, at + 64);
    const after = new Map(chunk.filter(file => file.status !== 'deleted').map(file => [file.path, file.path]));
    const before = new Map(chunk.filter(file => file.status !== 'added').map(file => [file.from ?? file.path, file.path]));
    const matches = await Promise.all([grep(to, after, 'additions'), grep(from, before, 'deletions')]);
    for (const match of matches.flat()) {
      const key = `${match.path}\0${match.line}\0${match.digest}`;
      if (seen.has(key)) continue;
      if (rows.length === MAX_MATCHES) return {matches: rows, limited: true};
      seen.add(key);
      rows.push(match);
    }
  }
  return {matches: rows, limited: false};
}
