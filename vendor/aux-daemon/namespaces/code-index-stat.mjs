/* See THIRD_PARTY.md for applicable source credits. */
import {createHash, randomBytes} from 'node:crypto';
import {lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const DIRC_MAGIC = 0x44495243; // 'DIRC'
const HEADER_BYTES = 12;
const SHA1_BYTES = 20;
const ENTRY_FIXED_BYTES = 62;
const FLAG_EXTENDED = 0x4000;
const FLAG_NAME_MASK = 0x0fff;
const MODE_TYPE_MASK = 0o170000;
const MODE_REGULAR = 0o100000;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;
const NANOS_PER_SECOND = 1_000_000_000n;
const UINT32_MASK = 0xffffffffn;

const defaultLstat = target => {
  try {
    return lstatSync(target, {bigint: true});
  } catch {
    return null;
  }
};

/** Parses a Git index v2/v3 buffer after verifying its header, SHA-1 checksum, entry framing, and
 * extensions (rejecting v4 path compression, SHA-256 indexes, and split-index `link` files so callers
 * can fall back cleanly to git). */
export function parseGitIndex(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < HEADER_BYTES + SHA1_BYTES) return null;
  if (buffer.readUInt32BE(0) !== DIRC_MAGIC) return null;
  const version = buffer.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;

  const bodyEnd = buffer.length - SHA1_BYTES;
  const expectedSha = createHash('sha1').update(buffer.subarray(0, bodyEnd)).digest();
  if (!expectedSha.equals(buffer.subarray(bodyEnd))) return null;

  const entryCount = buffer.readUInt32BE(8);
  const entries = new Array(entryCount);
  let offset = HEADER_BYTES;

  for (let i = 0; i < entryCount; i++) {
    if (offset + ENTRY_FIXED_BYTES > bodyEnd) return null;
    const mtimeSec = buffer.readUInt32BE(offset + 8);
    const ino = buffer.readUInt32BE(offset + 20);
    const mode = buffer.readUInt32BE(offset + 24);
    const size = buffer.readUInt32BE(offset + 36);
    const flags = buffer.readUInt16BE(offset + 60);
    const stage = (flags >> 12) & 0x3;
    const extended = (flags & FLAG_EXTENDED) !== 0;
    if (extended && version < 3) return null;

    const pathStart = offset + ENTRY_FIXED_BYTES + (extended ? 2 : 0);
    if (pathStart >= bodyEnd) return null;

    const nameLen = flags & FLAG_NAME_MASK;
    let pathEnd;
    if (nameLen < FLAG_NAME_MASK) {
      pathEnd = pathStart + nameLen;
      if (pathEnd >= bodyEnd || buffer[pathEnd] !== 0) return null;
    } else {
      pathEnd = buffer.indexOf(0, pathStart);
      if (pathEnd < 0 || pathEnd >= bodyEnd) return null;
    }

    const entryPath = buffer.toString('utf8', pathStart, pathEnd);
    entries[i] = {offset, mode, stage, size, mtimeSec, ino, path: entryPath};
    offset = offset + ((pathEnd - offset + 8) & ~7);
    if (offset > bodyEnd) return null;
  }

  // Validate trailing extensions up to the checksum and reject split indexes (`link`).
  while (offset < bodyEnd) {
    if (offset + 8 > bodyEnd) return null;
    const sig = buffer.toString('ascii', offset, offset + 4);
    if (sig === 'link') return null;
    const extSize = buffer.readUInt32BE(offset + 4);
    offset += 8 + extSize;
    if (offset > bodyEnd) return null;
  }
  if (offset !== bodyEnd) return null;

  return {version, entries};
}

/** Reads entries from a Git index file on disk, or null if absent/unsupported. */
export function readIndexEntries(indexPath) {
  let buffer;
  try {
    buffer = readFileSync(indexPath);
  } catch {
    return null;
  }
  return parseGitIndex(buffer);
}

function zeroStatFields(buf, offset) {
  buf.fill(0, offset, offset + 24);
  buf.fill(0, offset + 28, offset + 40);
}

/** Rewrites stat cache fields and trailing SHA-1 in a copy of `buffer` using live `lstat` data from
 * `worktreePath`. Returns `{ok: true, buffer, version, updated, skipped, total}` or `{ok: false, reason}`. */
export function restatIndexBuffer(buffer, worktreePath, {lstat = defaultLstat} = {}) {
  const parsed = parseGitIndex(buffer);
  if (!parsed) return {ok: false, reason: 'unsupported'};

  const out = Buffer.from(buffer);
  let updated = 0;
  let skipped = 0;

  for (const entry of parsed.entries) {
    const modeType = entry.mode & MODE_TYPE_MASK;
    if (entry.stage !== 0 || modeType === MODE_GITLINK) {
      skipped++;
      continue;
    }
    if (!entry.path || entry.path.startsWith('/') || entry.path.split('/').includes('..')) {
      zeroStatFields(out, entry.offset);
      skipped++;
      continue;
    }

    const st = lstat(path.join(worktreePath, entry.path));
    const kindMatches = st && (
      (modeType === MODE_REGULAR && st.isFile())
      || (modeType === MODE_SYMLINK && st.isSymbolicLink())
    );
    if (!kindMatches) {
      zeroStatFields(out, entry.offset);
      skipped++;
      continue;
    }

    const fileSize = Number(st.size & UINT32_MASK) >>> 0;
    const hadStat = entry.mtimeSec !== 0 || entry.size !== 0;
    if (modeType === MODE_REGULAR && hadStat && fileSize !== entry.size) {
      zeroStatFields(out, entry.offset);
      skipped++;
      continue;
    }

    const ctimeSec = Number((st.ctimeNs / NANOS_PER_SECOND) & UINT32_MASK) >>> 0;
    const ctimeNsec = Number(st.ctimeNs % NANOS_PER_SECOND) >>> 0;
    const mtimeSec = Number((st.mtimeNs / NANOS_PER_SECOND) & UINT32_MASK) >>> 0;
    const mtimeNsec = Number(st.mtimeNs % NANOS_PER_SECOND) >>> 0;
    const dev = Number(st.dev & UINT32_MASK) >>> 0;
    const ino = Number(st.ino & UINT32_MASK) >>> 0;
    const uid = Number(st.uid & UINT32_MASK) >>> 0;
    const gid = Number(st.gid & UINT32_MASK) >>> 0;

    out.writeUInt32BE(ctimeSec, entry.offset);
    out.writeUInt32BE(ctimeNsec, entry.offset + 4);
    out.writeUInt32BE(mtimeSec, entry.offset + 8);
    out.writeUInt32BE(mtimeNsec, entry.offset + 12);
    out.writeUInt32BE(dev, entry.offset + 16);
    out.writeUInt32BE(ino, entry.offset + 20);
    // offset + 24..27 holds mode (preserved from the tree)
    out.writeUInt32BE(uid, entry.offset + 28);
    out.writeUInt32BE(gid, entry.offset + 32);
    out.writeUInt32BE(fileSize, entry.offset + 36);
    updated++;
  }

  const bodyEnd = out.length - SHA1_BYTES;
  createHash('sha1').update(out.subarray(0, bodyEnd)).digest().copy(out, bodyEnd);
  return {ok: true, buffer: out, version: parsed.version, updated, skipped, total: parsed.entries.length};
}

/** Atomically restats `indexPath` on disk against `worktreePath`. */
export function restatIndex(indexPath, worktreePath, options) {
  let raw;
  try {
    raw = readFileSync(indexPath);
  } catch (error) {
    return {ok: false, reason: error?.code || 'read-failed'};
  }
  const result = restatIndexBuffer(raw, worktreePath, options);
  if (!result.ok) return result;

  const temporary = `${indexPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, result.buffer);
    renameSync(temporary, indexPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    return {ok: false, reason: error?.code || 'write-failed'};
  }
  return {ok: true, version: result.version, updated: result.updated, skipped: result.skipped, total: result.total};
}
