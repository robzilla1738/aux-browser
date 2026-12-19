import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {sha256Hex} from './drive.ts';
import {attachmentToken, openAttachment, sealAttachment, SEAL_OVERHEAD, SEALED_TYPE, type AttachmentContext} from './attachment-crypto.ts';
import {CHAT_INDEX_STEM as INDEX_STEM, LEGACY_INDEX} from './chat-index-name.ts';
import {commitTimeoutMs} from '../auth/transfer-fetch.ts';
import {LEGACY_ENVELOPE_BYTES, SESSION_PART_BYTES, legacyEnvelopeSize, openedEnvelope, readSnapshotParts, sealedEnvelope, snapshotDigest, snapshotJson, snapshotParts,
  type SnapshotManifest, type SnapshotPart} from './chat-snapshot-parts.ts';
import {chatRecordComplete, type ChatIndex, type ChatRecord} from './progress.ts';
import {SET_ASIDE_RETRY_MS} from '../../../../vendor/aux-daemon/stores/organizationSyncSetAside.mjs';

export const BACKUP_DELAY_MS = 5000, BUSY_BACKUP_EVERY_MS = 5 * 60_000, DISCOVERY_EVERY_MS = 30_000, MAX_BLOB_BYTES = 100 * 1024 * 1024;
const PREFETCH_RECORD_CONCURRENCY = 6, PREFETCH_PART_CONCURRENCY = 4, PICTURE_PREFETCH_CONCURRENCY = 4, PREFETCH_MAX_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_PROTOCOL = {'X-Aux-Session-Backup-Version': '2'};
const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const SESSION_RECORDS_MAX = 1_000_000, SESSION_ROWS_MAX = 2 * SESSION_RECORDS_MAX, SESSION_LIMIT = 'SESSION_LIMIT', SESSION_ROWS_LIMIT = 'SESSION_ROWS_LIMIT';
/** The index's own bound: an entry is a few hundred bytes, and the index holds the limit's chats and their conflict copies,
 * read as one string, which V8 keeps under 512 MiB. */
const MAX_INDEX_BYTES = 500 * 1024 * 1024;
const CONFLICT_MARK = ' (conflict copy)', CONFLICT_ID = /-conflict-[a-f0-9]{16}$/;
/** During a discovery the index is written at most every this many restored chats or this long, and at its end; each restored
 * chat's own journal holds its entry until then, so a crash loses none of them. */
export const INDEX_SAVE_EVERY = 200, INDEX_SAVE_EVERY_MS = 10_000;
/** Read times are gathered and written together, each chat's at most once in this long: every metadata write moves the
 * account's `sessions` events digest, and a Mac on 701 lists every chat again for each. */
export const READ_EVERY_MS = 10_000, READS_PER_WINDOW = 30;
/** The index of what was synced, one per user of the account's slot (`<stem>-<16 hex of the user>.json`); before 709 one
 * for the slot (`LEGACY_INDEX`), which a build before 709 still reads; and either one retired for another owner
 * (`….retired-<at>`, startup-steps.ts). The one source of these names. */
const USER_HASH = 16;
export const indexFileName = (userId: string) => `${INDEX_STEM}-${sha256Hex(Buffer.from(userId)).slice(0, USER_HASH)}.json`;
const CHAT_INDEX_FILE = new RegExp(`^${INDEX_STEM}(?:-[a-f0-9]{${USER_HASH}})?\\.json(?:\\.retired-\\d+)?$`);
/** The service's listing cursor (opaque), kept to list only what changed since; one longer than this is not kept. */
const MAX_CURSOR_LENGTH = 1024;
/** A recorded restore's journal, and (from an earlier 702 build) one recorded in the restore's own journal. */
const DONE_JOURNAL = /^cloud-restored?-[a-f0-9]{64}\.json$/;
/** An account's chat sync folder, under its control folder. */
export const syncFolderOf = (accountRoot: string) => path.join(accountRoot, 'sync');

/** What chat sync holds in an account's sync folder, for every user who synced there, read from its files alone: the local
 * ids it knows (each index, restores not yet in one, deletions waiting to be sent) and whether a restore is unfinished, which its next pass
 * puts right. For work elsewhere that must leave sync's chats to it. A file that does not read throws. */
export function chatSyncHolds(directory: string): {known: Set<string>; restoring: boolean} {
  const known = new Set<string>(), read = (name: string) => JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as Record<string, unknown>;
  let restoring = false;
  for (const name of (() => { try { return readdirSync(directory); } catch { return []; } })()) {
    if (CHAT_INDEX_FILE.test(name)) for (const id of Object.keys((read(name).sessions as object | undefined) ?? {})) known.add(id);
    else if (DONE_JOURNAL.test(name)) {
      const journal = read(name);
      known.add(String(journal.id));
      restoring ||= journal.done !== true;
    } else if (/^cloud-delete-[a-f0-9]{64}\.json$/.test(name)) known.add(String(read(name).sessionId));
  }
  return {known, restoring};
}

export type ChatMeta = {id: string; title: string; projectId: string | null; parentId: string | null; harnessId: string; model: unknown;
  createdAt: string; updatedAt: string; readAt: string; archivedAt: string | null; pinnedAt: string | null; wasActive: boolean;
  slipstream?: true;
  /** The compare group it was sent in with other models (sessions.compare), so the group stays one on every Mac. */
  compare?: {id: string; index: number; plans?: boolean};
  /** Organization's stable Space ID, with no local browser binding or other tool state. */
  memorySpaceId?: string};
export type Row = {id: string; msg: {role: string; timestamp: number; [field: string]: unknown}};
export type Snapshot = {version: 1; session: ChatMeta; rows: Row[]; turns: {turnId: string; filesChanged: string[]}[]; originSessionId?: string};
export type CloudRecord = ChatRecord & {blobId: string | null; sha256: string | null; size: number | null; updatedAt: string;
  /** Large backups carry the ordered IDs of the objects authenticated by their sealed manifest. */
  parts?: string[];
  /** The record's metadata slot, on a service that has one: sealed, base64. */
  meta?: string | null; metaRevision?: number};
export type SyncState = string;
/** `backupDigest` is what this Mac last synced of the chat (`contentOf`), and `contentDigest` the same in 702 to 708's terms
 * (`rawContentOf`, the rows as they are), which those builds read. An entry from 702 to 708 has only `contentDigest`, and one
 * from before 702 the whole snapshot's digest as `localDigest`: each is read until the chat is next synced. */
type Entry = {cloudId: string; revision: number | null; backupDigest?: string; contentDigest?: string; localDigest?: string; localState?: SyncState | undefined;
  /** The metadata slot (`/sync/sessions/<id>/meta`): its revision and the read time it holds, as this Mac last wrote or read it. */
  metaRevision?: number; metaReadAt?: string | undefined; originSessionId?: string; pendingDelete?: boolean; deleted?: boolean;
  deleteConflict?: {revision: number; id: string};
  /** The Project the cloud has the chat in, which this Mac can't link it to: the chat is compared as in it while it is in none
   * here. Not here yet, it is also backed up in it, and linked once it arrives. Deleted elsewhere (`desiredProjectGone`), the
   * chat's next backup from here, after a change of the person's, is in none: only that Mac's own version keeps the link
   * meanwhile, and no Mac is sent a Project it no longer has. */
  desiredProjectId?: string; desiredProjectGone?: true;
  /** The tool pictures the service holds for the chat's attachments (their sha256), as this Mac last bound or restored them:
   * sealed, or named by the chat and so held by whichever Mac has them. */
  pictures?: string[];
  /** Pictures here the service doesn't hold yet (the pace, its storage, a refusal): bound by the minute poll. */
  picturesOwed?: true;
  /** The conflict copy this chat goes as, chosen before any of it was uploaded: its id, whether it is a family of its own (the
   * chat was deleted elsewhere), the pictures already bound to that family, and what each try sent (`contentOf`, the last few),
   * so an upload whose answer was lost is known again. Dropped once the copy is published. */
  pendingCopy?: {id: string; family?: true; pictures?: string[]; sent?: string[]; unsealed?: string[]; readable?: string[]};
  /** Pictures the chat here names but has not (the service couldn't give them at the restore): fetched by the minute poll. */
  picturesMissing?: true;
  /** LEGACY: pictures (their sha256) the family may hold readable, as a build before sealing bound them: sealed by the minute
   * poll from this Mac's copy, which then looks whether the readable one is there. */
  unsealed?: string[];
  /** LEGACY: the family's readable bindings (`attachments/<name>`, `attachments/picture-<sha256>`) this Mac saw there with
   * their sealed twin bound. Retired once every other Mac seals (`readableRetired`); one the service says is gone and not
   * retired was the person's delete, so its sealed twin goes too. */
  readable?: string[]};
type SetAside = {revision: number; at: number};
type Index = ChatIndex & {userId: string; file: string; directory: string; sessions: Record<string, Entry>; queue: Promise<unknown>; save: Promise<unknown>;
  seq: number; done: Map<string, number>; dirty: number; savedAt: number; cursor?: string | undefined; setAside: Record<string, SetAside>;
  retrying?: boolean;
  /** The slot's index from before 709, while it is this user's: written beside the user's own. */
  legacy?: string;
  /** How far the one look at every chat for pictures it names has gone: the last id, or true once done. */
  pictureScan?: string | true;
  /** LEGACY: how far the one look at every chat for files a build before sealing bound readable has gone ('' to begin; the
   * last id; true once done). An index saved without it is from before sealing: its `pictures` were bound readable. */
  attachmentScan?: string | true;
  /** A never-published copy's sealed pictures this Mac couldn't remove without the key: removed once it is back. */
  orphans?: {family: string; pictures: string[]}[];
  /** The service lists with a cursor: it counts only live chats against its limit, answers that limit with 409 alone, and has
   * the metadata slot. Learned from its last listing (and a kept cursor). */
  current: boolean};
/** A restore's journal: what to put back if it did not finish, and the entry to record (new in 702; `done` once it has). */
type RestoreJournal = {version: 1; identity: string; id: string; existed: boolean; previousRows: Row[]; previousRowsDigest: string; targetDigest: string;
  /** The restored chat's content (`contentOf`; from 702 to 708 `rawContentOf`, as `targetContent`), which the chat here is
   * compared with: the whole snapshot's digest also holds the cloud's `originSessionId`, which a chat here never has, so
   * before 702 a finished restore always read as unfinished. */
  targetBackup?: string; targetContent?: string; entry?: Entry; done?: true; seq?: number};

/** The core thread's chat store, as chat sync uses it. */
export interface ChatStore {
  /** The chat as a snapshot's parts, or null for no chat, an incognito or an ephemeral one. */
  snapshot(accountId: number, id: string): Promise<Omit<Snapshot, 'version'> | null>;
  /** The chat's metadata and turns without re-reading its transcript (for post-restore digest computation). */
  snapshotMeta?(accountId: number, id: string): {session: ChatMeta; turns: Snapshot['turns']} | null;
  /** Every chat of the account that may sync: any parent, archived ones included, never ephemeral. */
  list(accountId: number): string[];
  /** The chat's cheap change state, without reading its transcript: the row's update time and transcript revision. Its read
   * time and whether a run is going are not part of it. */
  syncState(accountId: number, id: string): SyncState | null;
  exists(accountId: number, id: string): boolean;
  /** Running, waiting on the person, queued, loading, incognito or ephemeral. */
  busy(accountId: number, id: string): boolean;
  /** Writes the snapshot as the chat (made, or replaced when `existing`), in one transaction with its transcript and turns. A
   * row's id is the message's id here before (one new to the chat has another): its routines follow it. */
  restore(accountId: number, snapshot: Snapshot, options: {existing: boolean}): void;
  /** When the chat was last read here (ISO), or null for no chat that syncs. */
  readAt(accountId: number, id: string): string | null;
  /** Marks it read at `at` (from another Mac), touching nothing else. */
  setReadAt(accountId: number, id: string, at: string): void;
  /** Writes a chat's transcript rows (a restore that did not finish put back; pictures fetched later), with its turns' changed
   * files when given. */
  rewriteRows(accountId: number, id: string, rows: Row[], turns?: Snapshot['turns']): void;
  /** Removes the chat here only (the cloud already deleted it). */
  remove(accountId: number, id: string): void;
  /** Moves a rewritten chat's code checkpoints after their messages (Rewind waits meanwhile). Done again, it changes nothing. */
  moveCheckpoints(accountId: number, id: string, moves: CheckpointMoves): Promise<void>;
  /** Whether this Mac has the Project (a chat may be linked to it). */
  hasProject(accountId: number, projectId: string): boolean;
  /** The chats that may sync linked to the Project. */
  projectChats(accountId: number, projectId: string): string[];
  /** Links the chat to the Project when it is in none and the Project is here. Whether its Project is settled: it is in one
   * now, or there is no such chat. */
  linkProject(accountId: number, id: string, projectId: string): boolean;
}
type Owner = {identity: string; userId: string; generation: number};
export type ChatSyncDeps = {
  store: ChatStore;
  /** The account's transfer identity (its id, incarnation, user and creation time), checked around each attachment step. */
  transfer?(accountId: number): string | null;
  /** The owner chat sync works for (sync and Chats on), or null. */
  owner(accountId: number): Owner | null;
  pausedOwner?(accountId: number): Owner | null;
  key(accountId: number): Promise<Buffer>;
  /** An authenticated request to the service, answered as it came. `transfer`: it moves a chat's or an attachment's bytes, and
   * may take longer than a plain one (a byte body is one already). */
  request(accountId: number, method: string, path: string, init?: {headers?: Record<string, string>; body?: string | Uint8Array; transfer?: boolean; timeoutMs?: number; signal?: AbortSignal}): Promise<Response>;
  syncDir(accountId: number): string;
  /** A completed upload's bytes in the chat's local attachments folder. */
  readAttachment?(accountId: number, chatId: string, file: string): Promise<Buffer>;
  /** LEGACY: whether every other Mac signed in to the account runs a build that seals attachments, so the readable copies a
   * build before sealing left may go (such a Mac reads only those; sealing-peers.ts). Without it, or answering false, they
   * stay. */
  readableRetired?(accountId: number): Promise<boolean>;
  /** Runs a write through the daemon's write boundary (`daemon.boundary.sync`): every file chat sync writes or removes. */
  write<R>(work: () => R): R;
  progress?: {chatRecords(accountId: number, index: ChatIndex, records: ChatRecord[]): void; chatCounts(accountId: number, index: ChatIndex, record?: ChatRecord, local?: Entry): void;
    /** A listing of only what changed since the last (`?since=`). */
    chatChanges?(accountId: number, index: ChatIndex, records: ChatRecord[]): void;
    /** The service is full for this owner (`refused` chats not backed up because of it), or not (null). */
    chatLimit?(accountId: number, index: ChatIndex, refused: number | null): void;
    chatWaiting?(accountId: number, index: ChatIndex, waiting: {setAside: string[]; tooLarge: number; unreadable: number; picturesFull: number}): void};
  log(message: string, fields?: Record<string, unknown>): void;
  /** Tests: restored chats between the index's writes during a discovery (`INDEX_SAVE_EVERY`), so a restore past it is smaller. */
  indexSaveEvery?: number;
};

import {storedAttachmentPath} from '../data/attachments.ts';
export {storedAttachmentPath};
/** The files the person attached to the chat (its messages' `attachments`), one per stored path. */
const attachedFiles = (snapshot: Snapshot) => [...new Map(snapshot.rows.flatMap(({msg}) => Array.isArray(msg.attachments) ? msg.attachments as Attachment[] : [])
  .filter(attachment => attachment && typeof attachment.id === 'string' && storedAttachmentPath(attachment.path)).map(attachment => [storedAttachmentPath(attachment.path), attachment] as const)).values()];
/** Picture uploads a Mac starts for an account in a window (`sendPictures`). */
export const PICTURES_PER_WINDOW = 500, PICTURE_WINDOW_MS = 10 * 60_000;
/** LEGACY: uploads sealing what a build before sealing left readable, files and pictures, a Mac starts in that window; and in
 * one minute poll at most this many files and bytes. */
export const UPGRADES_PER_WINDOW = 100, UPGRADE_FILES_PER_POLL = 20, UPGRADE_BYTES_PER_POLL = 256 * 1024 * 1024;
/** A failed attachment try waits a minute, doubling to six hours. */
export const ATTACHMENT_RETRY_MS = [60_000, 6 * 60 * 60_000] as const;
/** The most a sealed upload or a stored attachment may be: a 100 MiB file and what its seal adds. */
const MAX_SEALED_BYTES = MAX_BLOB_BYTES + SEAL_OVERHEAD;
export const ATTACHMENT_TEXT = Object.freeze({
  changed: 'Account changed during cloud attachment transfer.', tooLarge: 'Cloud attachment exceeds 100 MiB.', metadata: 'Invalid private attachment backup metadata.',
  noBody: 'Private attachment body missing.', overSize: 'Private attachment exceeds declared size.', integrity: 'Private attachment recovery integrity check failed.',
});
type Attachment = {id?: unknown; name: string; mimeType?: unknown; path?: unknown};
/** A file's backup (or, `forget`, its removal) waiting in its journal. `uploaded`: the committed upload, `sealed` for `family`.
 * `retire`: uploads it no longer uses (a readable one from a build before sealing, a sealed one for another family or an
 * earlier copy of the file), retired once the new one is bound, each only if nothing binds it. `upgrade`: LEGACY, a readable
 * one may be bound at its path. `retryAt`/`delay`: a failed try waits, from a minute doubling to six hours. */
type PendingAttachment = {version: 1; owner: string; transfer: string | null; chatId: string; localPath: string; attachmentId: string; name: string; type: string;
  uploaded?: {id: string; sha256: string; sealed?: true; family?: string}; retire?: string[]; forget?: true; upgrade?: true; retryAt?: number; delay?: number};
type AttachedChat = {id: string; incognito?: boolean; ephemeral?: boolean};

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** A 429's `Retry-After`, when it gave one. */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, message: string, code?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The whole snapshot's digest: what a restore checkpoint and a conflict copy's check compare. */
const digestOf = snapshotDigest;
/** A picture in a tool's result: a screenshot, an image file read. */
const isPicture = (part: unknown): part is {type: 'image'; data: string; mimeType?: unknown} =>
  !!part && typeof part === 'object' && (part as {type?: unknown}).type === 'image' && typeof (part as {data?: unknown}).data === 'string';
/** A tool's picture as a backup carries it: a line of text (what a Mac before 709 shows) naming the picture by its bytes'
 * sha256, which the chat's attachments on the service hold (sealed, at its token), with the part's other fields, so it comes
 * back as it was. */
type PictureRef = {type: 'text'; text: string; picture: {sha256: string; part: Record<string, unknown>}};
const isPictureRef = (part: unknown): part is PictureRef => {
  const picture = (part as {type?: unknown; picture?: {sha256?: unknown; part?: {type?: unknown}}} | null)?.picture;
  return (part as {type?: unknown} | null)?.type === 'text' && typeof picture?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(picture.sha256) && picture.part?.type === 'image';
};
/** LEGACY: where a build before sealing bound a picture, readable. */
export const picturePath = (sha256: string) => `attachments/picture-${sha256}`;
const pictureBytes = (part: {data: string}) => Buffer.from(part.data, 'base64');
function pictureRef({data: _data, ...part}: {type: 'image'; data: string; mimeType?: unknown}, sha256: string): PictureRef {
  return {type: 'text', text: `[${typeof part.mimeType === 'string' ? part.mimeType : 'image'} from another Mac]`, picture: {sha256, part}};
}
/** Every part of the rows' tool results. */
const toolParts = (rows: Row[]) => rows.flatMap(({msg}) => msg.role === 'toolResult' && Array.isArray(msg.content) ? msg.content as unknown[] : []);
/** The rows with each row's id its offset as the transcript is written from them: a row a store skipped as unreadable leaves
 * no gap. A row already at its offset is the same object. */
function renumbered(rows: Row[]): Row[] {
  let offset = 0;
  return rows.map(row => {
    const id = String(offset);
    offset += Buffer.byteLength(`${JSON.stringify(row.msg)}\n`);
    return row.id === id ? row : {...row, id};
  });
}
/** The rows as a backup holds them: each tool picture as its reference, renumbered. A row with no picture is the same object. */
function backupRows(rows: Row[]): Row[] {
  return renumbered(rows.map(row => {
    const {msg} = row, content = msg.content;
    return msg.role === 'toolResult' && Array.isArray(content) && content.some(isPicture)
      ? {...row, msg: {...msg, content: content.map(part => isPicture(part) ? pictureRef(part, sha256Hex(pictureBytes(part))) : part)}} : row;
  }));
}
const JOURNAL_CHUNK = 1 << 20;
const msgKey = (text: string) => createHash('sha256').update(text).digest('base64');
const isSimpleRow = (row: Row) => {
  const keys = Object.keys(row);
  return keys.length === 2 && keys[0] === 'id' && keys[1] === 'msg';
};
/** Streams backup (`contentOf`) and/or raw (`rawContentOf`) snapshot digests in a single pass without cloning `rows`. */
function streamDigests(snapshot: Snapshot, options: {backup: boolean; raw: boolean; renumberRaw?: boolean}) {
  const {originSessionId: _origin, ...rest} = snapshot;
  const {readAt: _read, wasActive: _active, ...session} = rest.session;
  const normalized = {...rest, session};
  const backupHash = options.backup ? createHash('sha256') : undefined;
  const rawHash = options.raw ? createHash('sha256') : undefined;
  const both = (piece: string) => {
    backupHash?.update(piece);
    rawHash?.update(piece);
  };
  both('{');
  let first = true;
  for (const [key, value] of Object.entries(normalized)) {
    if (value === undefined) continue;
    both((first ? '' : ',') + JSON.stringify(key) + ':');
    first = false;
    if (key === 'rows') {
      both('[');
      const rows = value as Row[];
      let rawOffset = 0, backupOffset = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (i) both(',');
        const {msg} = row, content = msg.content;
        const msgJson = JSON.stringify(msg);
        const simple = options.renumberRaw || isSimpleRow(row);
        if (rawHash) {
          if (options.renumberRaw) {
            rawHash.update(`{"id":"${rawOffset}","msg":${msgJson}}`);
            rawOffset += Buffer.byteLength(msgJson) + 1;
          } else if (simple) {
            rawHash.update(`{"id":${JSON.stringify(row.id)},"msg":${msgJson}}`);
          } else {
            rawHash.update(JSON.stringify(row) ?? 'null');
          }
        }
        if (backupHash) {
          const hasPic = msg.role === 'toolResult' && Array.isArray(content) && content.some(isPicture);
          if (hasPic) {
            const backupMsg = {...msg, content: (content as unknown[]).map(part => isPicture(part) ? pictureRef(part, sha256Hex(pictureBytes(part))) : part)};
            const backupMsgJson = JSON.stringify(backupMsg);
            const backupId = String(backupOffset);
            backupOffset += Buffer.byteLength(backupMsgJson) + 1;
            backupHash.update(simple ? `{"id":"${backupId}","msg":${backupMsgJson}}` : JSON.stringify({...row, id: backupId, msg: backupMsg}));
          } else {
            const backupId = String(backupOffset);
            backupOffset += Buffer.byteLength(msgJson) + 1;
            backupHash.update(simple ? `{"id":"${backupId}","msg":${msgJson}}` : JSON.stringify(row.id === backupId ? row : {...row, id: backupId}));
          }
        }
      }
      both(']');
    } else if (key === 'turns') {
      both('[');
      for (const [index, turn] of (value as unknown[]).entries()) both((index ? ',' : '') + (JSON.stringify(turn) ?? 'null'));
      both(']');
    } else both(JSON.stringify(value));
  }
  both('}');
  return {backupDigest: backupHash?.digest('hex'), contentDigest: rawHash?.digest('hex')};
}
/** Writes a restore journal row by row so large `previousRows` never build a monolithic JSON string. */
function writeRestoreJournal(file: string, saved: RestoreJournal) {
  const fd = openSync(file, 'wx', 0o600);
  try {
    const {previousRows, ...rest} = saved;
    let chunk = `${JSON.stringify(rest).slice(0, -1)},"previousRows":[`;
    for (let i = 0; i < previousRows.length; i++) {
      chunk += (i ? ',' : '') + JSON.stringify(previousRows[i]);
      if (chunk.length >= JOURNAL_CHUNK) {
        writeFileSync(fd, chunk, 'utf8');
        chunk = '';
      }
    }
    writeFileSync(fd, `${chunk}]}`, 'utf8');
  } finally {
    closeSync(fd);
  }
}
const backupOf = (snapshot: Snapshot): Snapshot => ({...snapshot, rows: backupRows(snapshot.rows)});
/** The digest of what a backup is for: the backup's form of the snapshot, less when it was read, whether a run was going, and
 * the id it was first published from (sync's own note, which a local snapshot lacks). */
const contentOf = (snapshot: Snapshot) => streamDigests(snapshot, {backup: true, raw: false}).backupDigest!;
/** 702 to 708's content digest, of the rows as they are. */
function rawContentOf({originSessionId: _origin, ...snapshot}: Snapshot) {
  const {readAt: _read, wasActive: _active, ...session} = snapshot.session;
  return snapshotDigest({...snapshot, session});
}
/** Whether the chat holds what this Mac last synced of it. */
const unchanged = (entry: Entry | undefined, snapshot: Snapshot) => !!entry && (entry.backupDigest !== undefined ? entry.backupDigest === contentOf(snapshot)
  : entry.contentDigest !== undefined ? entry.contentDigest === rawContentOf(snapshot) : entry.localDigest === digestOf(snapshot));
/** The entry with what was synced: `backupDigest`, and 702 to 708's `contentDigest` beside it, so a build before 709 run on
 * this home takes the chat as unchanged too. No digest from before 702. */
const synced = ({localDigest: _legacy, ...entry}: Entry, snapshot: Snapshot, localState: SyncState): Entry => {
  const {backupDigest, contentDigest} = streamDigests(snapshot, {backup: true, raw: true});
  return {...entry, backupDigest: backupDigest!, contentDigest: contentDigest!, localState};
};
/** The pictures a snapshot names that the service holds for it (its references). */
const boundPictures = (snapshot: Snapshot) => [...new Set(toolParts(snapshot.rows).filter(isPictureRef).map(part => part.picture.sha256))].sort();
/** LEGACY: the readable bookkeeping an entry or a copy carries into its next form, for the same family. */
const carried = (holder?: {unsealed?: string[]; readable?: string[]}) =>
  ({...holder?.unsealed?.length ? {unsealed: holder.unsealed} : {}, ...holder?.readable?.length ? {readable: holder.readable} : {}});
/** The snapshot with the Project the cloud has it in, while it is in none here. */
const withHeldProject = (snapshot: Snapshot, projectId: string | undefined): Snapshot =>
  projectId && snapshot.session.projectId === null ? {...snapshot, session: {...snapshot.session, projectId}} : snapshot;
/** Where a rewrite moves a chat's messages, for its code checkpoints: each old id (a message's byte offset before) to its new
 * one, every message's id after (`present`; `length`, the transcript's bytes), the ids of byte-identical twins, which can't be
 * told apart (`dropped`), and when it was written (`before`: a checkpoint taken since is a later message's). */
export type CheckpointMoves = {moved: Map<string, string>; present: Set<string>; length: number; dropped: Set<string>; before: number;
  /** What becomes of each checkpoint, by its time, as the code module decided on the first run, kept in the journal (`onPlan`). */
  plan?: [number, string | null][]; onPlan?(plan: [number, string | null][]): void | Promise<void>};
/** The moves of writing `rows`, each row's id the message's before, as the transcript store numbers them (`${json}\n`). */
export function movesOf(rows: Row[], dropped: string[] = []): CheckpointMoves {
  const moved = new Map<string, string>(), present = new Set<string>();
  let length = 0;
  for (const {id, msg} of rows) {
    if (/^[0-9]+$/.test(id) && id !== String(length)) moved.set(id, String(length));
    present.add(String(length));
    length += Buffer.byteLength(`${JSON.stringify(msg)}\n`);
  }
  return {moved, present, length, dropped: new Set(dropped), before: Date.now()};
}
class RecordRefused extends Error {}
/** A chat this Mac can't back up as it is stays here until it changes. */
class Unsendable extends Error {
  readonly reason: 'size' | 'unreadable';
  constructor(message: string, reason: 'size' | 'unreadable') {
    super(message);
    this.reason = reason;
  }
}
const conflictId = (id: string) => `${id.slice(0, 90)}-conflict-${randomBytes(8).toString('hex')}`;
/** A title with the conflict marks it gathered (before 702 each publish of a copy added one) down to one, or to exactly one
 * when `marked`. */
export function conflictTitle(title: string, marked: boolean) {
  const bare = title.replace(/(?: \(conflict copy\))+$/, '');
  return marked || bare !== title ? bare + CONFLICT_MARK : bare;
}

/** Each cloud id the index syncs, to the local id that syncs as it (the first, should two). Made once per discovery: looking
 * each record up by scanning the index took half a minute at the service's 10,000 records. */
export function cloudIds(index: {sessions: Record<string, Entry>}) {
  const byCloud = new Map<string, string>();
  for (const [id, entry] of Object.entries(index.sessions)) if (!byCloud.has(entry.cloudId)) byCloud.set(entry.cloudId, id);
  return byCloud;
}

/** The local id a discovered cloud chat restores into: its own, unless a local chat with that id already syncs as another
 * record (a home cloned or restored from a backup), in which case beside it. */
export function discoveredLocalId(index: {identity: string; sessions: Record<string, Entry>}, record: {id: string}, byCloud = cloudIds(index)) {
  const mapped = byCloud.get(record.id);
  if (mapped) return mapped;
  const holder = index.sessions[record.id];
  if (!holder || holder.cloudId === record.id) return record.id;
  return `${record.id.slice(0, 90)}-restored-${sha256Hex(Buffer.from(`${index.identity}\0${record.id}`)).slice(0, 16)}`;
}

/** A snapshot read from the cloud, checked before it is used, its rows renumbered: a row's id is only its offset, which the
 * store numbers again as it writes, so a gap a store before 709 left (a line it skipped as unreadable) is no refusal. */
export function validSnapshot(snapshot: Snapshot, id: string): Snapshot {
  if (snapshot?.version !== 1 || snapshot.session?.id !== id || !ID.test(id) || typeof snapshot.session.title !== 'string' || snapshot.session.title.length > 10_000
    || !Array.isArray(snapshot.rows) || snapshot.rows.length > 100_000 || !Array.isArray(snapshot.turns)) throw Error('Invalid cloud session snapshot.');
  for (const key of ['createdAt', 'updatedAt', 'readAt'] as const) if (!Number.isFinite(Date.parse(snapshot.session[key]))) throw Error('Invalid session date.');
  for (const key of ['archivedAt', 'pinnedAt'] as const) if (snapshot.session[key] != null && !Number.isFinite(Date.parse(snapshot.session[key]!))) throw Error('Invalid optional session date.');
  for (const row of snapshot.rows) if (!row?.msg || typeof row.msg.role !== 'string' || !Number.isFinite(row.msg.timestamp)) throw Error('Invalid session message rows.');
  return {...snapshot, rows: renumbered(snapshot.rows)};
}

type PrefetchItem<T> = {key: number; bytes: number; item: T};
type PrefetchOutcome = {ok: true; bytes: Buffer} | {ok: false; error: unknown};
type PrefetchSlot = {promise?: Promise<PrefetchOutcome>; bytes: number};

/** Byte-bounded sliding-window ciphertext prefetcher: fetches raw blobs ahead of sequential consumption with at most
 * `concurrency` concurrent GETs and at most `maxBytes` of unconsumed buffered ciphertext (always admitting at least one
 * item so an oversized envelope or 16 MiB multipart chunk still fetches). Captures rejections inside slots so dropped or
 * aborted prefetches never emit unhandled rejections. */
function createBlobPrefetcher<T>(
  items: PrefetchItem<T>[],
  fetchBlob: (item: T, signal: AbortSignal) => Promise<Buffer>,
  {concurrency, maxBytes, canContinue}: {concurrency: number; maxBytes: number; canContinue: () => boolean},
) {
  const controller = new AbortController();
  const scheduled = new Set(items.map(entry => entry.key));
  const pending = new Map<number, PrefetchSlot>();
  const waiters: (() => void)[] = [];
  let next = 0, floor = -1, inFlight = 0, reservedBytes = 0, aborted = false;

  const notify = () => {
    while (waiters.length) waiters.shift()!();
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    controller.abort();
    pending.clear();
    reservedBytes = 0;
    notify();
  };

  const pump = () => {
    if (aborted) return;
    if (!canContinue()) return abort();
    while (next < items.length && items[next]!.key <= floor) next++;
    while (
      !aborted &&
      next < items.length &&
      inFlight < concurrency &&
      pending.size < concurrency &&
      (pending.size === 0 || reservedBytes + items[next]!.bytes <= maxBytes)
    ) {
      if (!canContinue()) return abort();
      const entry = items[next++]!;
      const slot: PrefetchSlot = {bytes: entry.bytes};
      pending.set(entry.key, slot);
      inFlight++;
      reservedBytes += entry.bytes;
      slot.promise = fetchBlob(entry.item, controller.signal).then(
        bytes => ({ok: true as const, bytes}),
        error => ({ok: false as const, error}),
      ).then(outcome => {
        inFlight--;
        if (pending.get(entry.key) === slot) {
          const actual = outcome.ok ? outcome.bytes.length : 0;
          reservedBytes += actual - slot.bytes;
          slot.bytes = actual;
        }
        notify();
        pump();
        return outcome;
      });
    }
  };

  const release = (key: number) => {
    if (key > floor) floor = key;
    const slot = pending.get(key);
    if (slot) {
      pending.delete(key);
      reservedBytes -= slot.bytes;
      slot.bytes = 0;
    }
    pump();
  };

  pump();

  return {
    async take(key: number): Promise<Buffer | undefined> {
      if (!scheduled.has(key) || aborted) return undefined;
      pump();
      while (!aborted && !pending.has(key) && next < items.length && items[next]!.key <= key) {
        await new Promise<void>(resolve => waiters.push(resolve));
        pump();
      }
      const slot = pending.get(key);
      if (!slot?.promise) return undefined;
      try {
        const outcome = await slot.promise;
        if (!outcome.ok) throw outcome.error;
        return outcome.bytes;
      } finally {
        release(key);
      }
    },
    drop: release,
    abort,
  };
}

export function createChatSync(deps: ChatSyncDeps) {
  const indexes = new Map<string, Promise<Index>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const applying = new Set<string>();
  /** Chats whose backup the service did not take (the network was down, a refusal): sent again by `retryUnsent`, the agent
   * sync's minute poll. Before 579 a failed backup waited for the next discovery, which may not come. */
  const unsent = new Map<string, {accountId: number; id: string}>();
  const multipartOwners = new Set<string>();
  const discovery = new Map<string, {at: number; running: boolean}>();
  /** A busy chat's held backup: by when it is sent even though the chat is still at work. */
  const holding = new Map<string, number>();
  /** Owners whose every chat this process has checked for a backup still owed (since it began, or since chat sync was last
   * switched on for them). */
  const swept = new Set<string>();
  /** Owners the service has refused a new chat for, with its code: `SESSION_LIMIT` (live chats) or `SESSION_ROWS_LIMIT` (records
   * of either kind, which no deletion frees). */
  const limits = new Map<string, string>();
  /** Chats not backed up because of it, by stamp: offered again once there may be room. */
  const refused = new Map<string, {accountId: number; id: string; identity: string}>();
  /** Chats too large to back up (or whose snapshot other Macs would refuse), by stamp, with the change state that was: not
   * read or sent again until the chat changes. */
  const tooLarge = new Map<string, {accountId: number; id: string; identity: string; state: SyncState; reason: 'size' | 'unreadable'}>();
  /** Chats whose pictures wait because the account's storage on the service is full, by stamp: for Settings. */
  const picturesFull = new Map<string, {accountId: number; identity: string}>();
  const stampOf = (accountId: number, id: string) => JSON.stringify([accountId, id]);
  const asideDue = (index: Index, aside: SetAside) => !!index.retrying || Date.now() - aside.at >= SET_ASIDE_RETRY_MS;
  const ownerOf = (accountId: number) => deps.owner(accountId)?.identity ?? null;
  const reportWaiting = (accountId: number, index: Index) => {
    const held = [...tooLarge.values()].filter(chat => chat.accountId === accountId && chat.identity === index.identity);
    deps.progress?.chatWaiting?.(accountId, index, {setAside: Object.keys(index.setAside), tooLarge: held.filter(chat => chat.reason === 'size').length,
      unreadable: held.filter(chat => chat.reason === 'unreadable').length,
      picturesFull: [...picturesFull.values()].filter(chat => chat.accountId === accountId && chat.identity === index.identity).length});
  };

  async function json<T>(accountId: number, method: string, route: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs?: number): Promise<T> {
    const identity = ownerOf(accountId);
    if (!identity) throw Error('Sign in before cloud session synchronization.');
    const response = await deps.request(accountId, method, route, {headers: {'Cache-Control': 'no-cache', ...headers, ...body === undefined ? {} : {'content-type': 'application/json'}},
      ...body === undefined ? {} : {body: JSON.stringify(body)}, ...timeoutMs ? {timeoutMs} : {}});
    if (ownerOf(accountId) !== identity) throw Error('Account changed during session synchronization.');
    if (!response.ok) {
      const details = (await response.json().catch(() => ({}))) as {code?: string; error?: {code?: string; message?: string}};
      const retryAfter = Number(response.headers.get('retry-after'));
      throw new ServiceError(response.status, details.error?.message ?? 'Cloud session synchronization failed', details.error?.code ?? details.code, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
    }
    return response.json() as Promise<T>;
  }
  const missing = (error: unknown) => error instanceof ServiceError && error.status === 404;

  // The index of synced chats, one per owner.
  async function indexOf(accountId: number, owner = deps.owner(accountId)): Promise<Index> {
    if (!owner) throw Error('Cloud session sync requires an active account.');
    let loading = indexes.get(owner.identity);
    if (!loading) {
      indexes.set(owner.identity, loading = (async () => {
        const directory = deps.syncDir(accountId), file = path.join(directory, indexFileName(owner.userId));
        type Saved = {version?: number; userId?: string; generation?: number; sessions?: Record<string, Entry>; through?: number; cursor?: string; setAside?: Record<string, SetAside>; pictureScan?: string | true;
          attachmentScan?: string | true; orphans?: {family: string; pictures: string[]}[]};
        const read = (name: string): Saved | undefined => {
          try {
            const stat = lstatSync(name);
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INDEX_BYTES) throw Error('Invalid cloud session index.');
            return JSON.parse(readFileSync(name, 'utf8'));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        };
        // The user's own index; before 709 one file for the account slot, which another user's sign-in wrote over. While that
        // one is this user's it is written too, so a build before 709 run on this home finds the index as it is, and it is the
        // one read: it is as new as the user's own, or newer after a build before 709 ran here.
        const legacyFile = path.join(directory, LEGACY_INDEX), legacy = read(legacyFile), mine = legacy?.userId === owner.userId;
        const saved = mine && legacy.generation === owner.generation ? legacy : read(file) ?? legacy;
        const index: Index = {identity: owner.identity, userId: owner.userId, generation: owner.generation, file, directory, sessions: Object.create(null), queue: Promise.resolve(), save: Promise.resolve(),
          seq: 0, done: new Map(), dirty: 0, savedAt: Date.now(), current: false, setAside: Object.create(null), ...mine ? {legacy: legacyFile} : {}};
        if (saved?.version === 1 && saved.userId === owner.userId && saved.generation === owner.generation && saved.sessions && typeof saved.sessions === 'object') {
          for (const [id, value] of Object.entries(saved.sessions)) if (ID.test(id) && value && typeof value === 'object') index.sessions[id] = value;
          if (Number.isSafeInteger(saved.through)) index.seq = saved.through!;
          if (typeof saved.cursor === 'string' && saved.cursor.length <= MAX_CURSOR_LENGTH) [index.cursor, index.current] = [saved.cursor, true];
          for (const [id, aside] of Object.entries(saved.setAside ?? {})) if (ID.test(id) && Number.isSafeInteger(aside?.revision) && Number.isFinite(aside.at)) index.setAside[id] = {revision: aside.revision, at: aside.at};
          if (saved.pictureScan === true || typeof saved.pictureScan === 'string') index.pictureScan = saved.pictureScan;
          if (saved.attachmentScan === true || typeof saved.attachmentScan === 'string') index.attachmentScan = saved.attachmentScan;
          if (Array.isArray(saved.orphans)) index.orphans = saved.orphans.filter(orphan => ID.test(orphan?.family ?? '') && Array.isArray(orphan.pictures));
        }
        const names = (() => { try { return readdirSync(directory); } catch { return []; } })();
        // Restores recorded after the index was last written, in their order.
        const replay: [string, RestoreJournal][] = [];
        for (const name of names) {
          if (!DONE_JOURNAL.test(name)) continue;
          const journal = JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as RestoreJournal;
          if (journal.done && journal.identity === owner.identity && ID.test(journal.id) && journal.entry && Number.isSafeInteger(journal.seq)) replay.push([path.join(directory, name), journal]);
        }
        const through = index.seq;
        for (const [journal, {id, entry, seq}] of replay.sort((left, right) => left[1].seq! - right[1].seq!)) {
          index.done.set(journal, seq!);
          index.seq = Math.max(index.seq, seq!);
          if (seq! > through) [index.sessions[id], index.dirty] = [entry!, index.dirty + 1];
        }
        // Deletions waiting to be sent, from before a restart.
        for (const name of names) {
          if (!/^cloud-delete-[a-f0-9]{64}\.json$/.test(name)) continue;
          const journal = JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as {identity?: string; sessionId?: string};
          if (journal.identity === owner.identity && ID.test(journal.sessionId ?? '')) index.sessions[journal.sessionId!] = {...index.sessions[journal.sessionId!] ?? {cloudId: journal.sessionId!, revision: null}, pendingDelete: true};
        }
        // LEGACY: an index from before sealing names the pictures bound readable. They are owed sealed: the minute poll seals
        // each this Mac has and binds it, at the upgrade's own pace, and looks once through every chat for such files. A copy
        // not yet published keeps its readable ones as unsealed, for its cleanup. A new index has nothing of its own to seal
        // (what it restores readable is sealed as it is restored). Kept with the index's next write; until then a start does
        // the same again.
        if (index.attachmentScan === undefined) {
          for (const entry of Object.values(index.sessions)) {
            if (entry.pictures?.length) [entry.unsealed, entry.pictures, entry.picturesOwed] = [[...new Set([...entry.unsealed ?? [], ...entry.pictures])], [], true];
            if (entry.pendingCopy?.pictures) [entry.pendingCopy.unsealed, entry.pendingCopy.pictures] = [entry.pendingCopy.pictures, []];
          }
          index.attachmentScan = Object.keys(index.sessions).length ? '' : true;
        }
        return index;
      })());
      loading.catch(() => indexes.delete(owner.identity));
    }
    return loading;
  }
  /** Writes the index, then forgets the journals of the restores it now holds. */
  function save(index: Index) {
    index.save = index.save.catch(() => {}).then(() => {
      const through = index.seq;
      deps.write(() => {
        mkdirSync(index.directory, {recursive: true, mode: 0o700});
        const text = JSON.stringify({version: 1, userId: index.userId, generation: index.generation, sessions: index.sessions, through, ...index.cursor ? {cursor: index.cursor} : {},
          ...Object.keys(index.setAside).length ? {setAside: index.setAside} : {}, ...index.pictureScan !== undefined ? {pictureScan: index.pictureScan} : {},
          ...index.attachmentScan !== undefined ? {attachmentScan: index.attachmentScan} : {},
          ...index.orphans?.length ? {orphans: index.orphans} : {}});
        // The slot's first: it is the one read while it is this user's, so a crash between the two leaves that one current.
        for (const file of index.legacy ? [index.legacy, index.file] : [index.file]) {
          const temporary = `${file}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
          writeFileSync(temporary, text, {mode: 0o600, flag: 'wx'});
          renameSync(temporary, file);
        }
      });
      [index.dirty, index.savedAt] = [0, Date.now()];
      for (const [journal, seq] of index.done) if (seq <= through) {
        deps.write(() => rmSync(journal, {force: true}));
        index.done.delete(journal);
      }
    });
    return index.save;
  }
  /** A restore's entry, kept in a journal of its own (`cloud-restored-`, which a build before 702 never reads, so a downgrade
   * can't take it for a restore to undo) until the index is next written: it is replayed if a crash comes first. The restore's
   * own journal goes once that one is written; one found beside it after a crash is done with. */
  function recordRestore(index: Index, journal: string, saved: RestoreJournal, entry: Entry) {
    const seq = ++index.seq, done = doneJournal(journal), temporary = `${done}.tmp-${randomBytes(8).toString('hex')}`;
    deps.write(() => {
      writeFileSync(temporary, JSON.stringify({...saved, previousRows: [], entry, done: true, seq}), {flag: 'wx', mode: 0o600});
      renameSync(temporary, done);
      rmSync(journal, {force: true});
    });
    index.done.set(done, seq);
    index.sessions[saved.id] = entry;
    index.dirty++;
  }
  /** Written now and then during a discovery, and at its end, rather than after each restored chat. */
  const saveSoon = (index: Index) => index.dirty >= (deps.indexSaveEvery ?? INDEX_SAVE_EVERY) || Date.now() - index.savedAt >= INDEX_SAVE_EVERY_MS ? save(index) : undefined;

  /** The chat as it syncs: in the Project `held` while it is in none here. */
  async function snapshotOf(accountId: number, id: string, held?: string): Promise<Snapshot | null> {
    const parts = await deps.store.snapshot(accountId, id);
    return parts ? withHeldProject({version: 1, ...parts}, held) : null;
  }

  async function stableSnapshotOf(accountId: number, id: string, held?: string) {
    const state = deps.store.syncState(accountId, id), snapshot = await snapshotOf(accountId, id, held);
    if (state === deps.store.syncState(accountId, id)) return {state, snapshot};
  }
  /** A chat's snapshot as its entry syncs it. */
  const syncedSnapshotOf = (accountId: number, id: string, index: Index) => stableSnapshotOf(accountId, id, index.sessions[id]?.desiredProjectId);

  /** Check the backup before it leaves this Mac, in the same way the receiver will. */
  function checkedBackup(snapshot: Snapshot): Snapshot {
    const backup = backupOf(snapshot);
    try {
      validSnapshot(backup, snapshot.session.id);
    } catch (error) {
      throw new Unsendable((error as Error).message, 'unreadable');
    }
    return backup;
  }

  function enqueue<T>(index: Index, work: () => Promise<T>): Promise<T> {
    const task = index.queue.catch(() => {}).then(work);
    index.queue = task;
    return task;
  }

  /** The JSON `pieces` (`plainBytes` of UTF-8) sealed as the chat's envelope, streamed into it. */
  function sealEnvelope(pieces: Iterable<string>, plainBytes: number, key: Buffer, owner: Owner, cloudId: string, domain: 'aux.session.v1' | 'aux.session.v2.manifest') {
    return sealedEnvelope(pieces, plainBytes, key, randomBytes(12), Buffer.from(JSON.stringify([domain, owner.userId, cloudId, owner.generation])), owner.generation);
  }
  // The metadata slot: the chat's read time, sealed apart from its transcript (its own associated data), so a read is sent
  // without the backup. Only on a current service; with 701's the read time rides with the next backup.
  const MAX_META_BYTES = 4096;
  async function sealRead(accountId: number, cloudId: string, readAt: string): Promise<string> {
    const owner = deps.owner(accountId)!, key = await deps.key(accountId);
    try {
      const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(JSON.stringify(['aux.session.meta.v1', owner.userId, cloudId, owner.generation])));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify({readAt})), cipher.final()]);
      return Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', generation: owner.generation, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')})).toString('base64');
    } finally {
      key.fill(0);
    }
  }
  /** The slot's read time, or undefined for one sealed under another key generation. */
  async function openRead(accountId: number, cloudId: string, meta: string): Promise<string | undefined> {
    const owner = deps.owner(accountId)!;
    const decoded = Buffer.from(meta, 'base64');
    if (decoded.length > MAX_META_BYTES) throw Error('Invalid session metadata.');
    const envelope = JSON.parse(decoded.toString('utf8')) as {version?: unknown; alg?: unknown; generation?: unknown; nonce?: string; tag?: string; ciphertext?: string};
    if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm' || !Number.isSafeInteger(envelope.generation) || !/^[A-Za-z0-9+/]{16}$/.test(envelope.nonce ?? '')
      || !/^[A-Za-z0-9+/]{22}==$/.test(envelope.tag ?? '') || typeof envelope.ciphertext !== 'string') throw Error('Invalid session metadata.');
    if (envelope.generation !== owner.generation) return undefined;
    const key = await deps.key(accountId);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce!, 'base64'));
      decipher.setAAD(Buffer.from(JSON.stringify(['aux.session.meta.v1', owner.userId, cloudId, owner.generation])));
      decipher.setAuthTag(Buffer.from(envelope.tag!, 'base64'));
      const {readAt} = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8')) as {readAt?: unknown};
      if (typeof readAt !== 'string' || !Number.isFinite(Date.parse(readAt))) throw Error('Invalid session metadata.');
      return readAt;
    } finally {
      key.fill(0);
    }
  }
  const later = (left: string | null | undefined, right: string | null | undefined) => !!left && (!right || Date.parse(left) > Date.parse(right));
  const latest = (left: string | undefined, right: string | undefined) => later(right, left) ? right : left;
  /** Per owner, the chats whose read time is to be written at the end of its window, and when the next window may start. */
  const reads = new Map<string, {chats: Set<string>; timer: boolean}>(), readsNotBefore = new Map<string, number>();
  /** A read time to write: gathered with the others for READ_EVERY_MS, then at most READS_PER_WINDOW of them written in the
   * account's queue; the rest, and all of them after the service's 429, in a later window. */
  function queueRead(accountId: number, id: string, index: Index) {
    const waiting = reads.get(index.identity) ?? reads.set(index.identity, {chats: new Set(), timer: false}).get(index.identity)!;
    waiting.chats.add(id);
    if (waiting.timer) return;
    waiting.timer = true;
    setTimeout(() => {
      waiting.timer = false;
      if (ownerOf(accountId) !== index.identity) return void reads.delete(index.identity);
      const due = [...waiting.chats].slice(0, READS_PER_WINDOW);
      for (const chat of due) waiting.chats.delete(chat);
      void enqueue(index, async () => {
        for (const [at, chat] of due.entries()) {
          const entry = index.sessions[chat];
          if (!entry || ownerOf(accountId) !== index.identity) continue;
          try {
            await sendRead(accountId, chat, index, entry);
          } catch (error) {
            // Rate limited: this one and the rest wait for the service's word, or a minute.
            for (const left of due.slice(at)) waiting.chats.add(left);
            readsNotBefore.set(index.identity, Date.now() + ((error as ServiceError).retryAfterMs ?? 60_000));
            break;
          }
        }
      }).catch(error => deps.log('[Aux cloud] Read state not sent; it goes with the next backup', {accountId, error: (error as Error).message}))
        .finally(() => { if (waiting.chats.size) queueRead(accountId, [...waiting.chats][0]!, index); });
    }, Math.max(READ_EVERY_MS, (readsNotBefore.get(index.identity) ?? 0) - Date.now())).unref?.();
  }
  /** Sends the chat's read time when it is later than what its slot holds. A slot another Mac wrote first (412) is read back
   * and merged (the later read time), and this Mac's is queued again if it is still the later. A deleted chat's slot is gone.
   * The service's 429 is thrown, for the batch to wait. */
  async function sendRead(accountId: number, id: string, index: Index, entry: Entry): Promise<void> {
    const readAt = deps.store.readAt(accountId, id);
    if (!index.current || entry.revision === null || entry.pendingDelete || entry.deleted || !later(readAt, entry.metaReadAt)) return;
    try {
      const reply = await json<{metaRevision?: unknown}>(accountId, 'PUT', `/sync/sessions/${entry.cloudId}/meta`, {meta: await sealRead(accountId, entry.cloudId, readAt!), metaRevision: entry.metaRevision ?? 0});
      if (!Number.isSafeInteger(reply.metaRevision)) throw Error('Invalid session metadata reply.');
      Object.assign(entry, {metaRevision: reply.metaRevision, metaReadAt: readAt});
      index.dirty++;
      await saveSoon(index);
    } catch (error) {
      if (error instanceof ServiceError && error.status === 429) throw error;
      if (error instanceof ServiceError && error.status === 412) {
        return json<CloudRecord>(accountId, 'GET', `/sync/sessions/${entry.cloudId}`).then(record => takeRead(accountId, id, index, entry, record))
          .catch(merge => deps.log('[Aux cloud] Read state not merged; the next discovery does', {accountId, sessionId: id, error: (merge as Error).message}));
      }
      if (!(error instanceof ServiceError && (error.code === 'SESSION_DELETED' || error.status === 404))) deps.log('[Aux cloud] Read state not sent; it goes with the next backup', {accountId, sessionId: id, error: (error as Error).message});
    }
  }
  /** A record's slot changed: its read time is taken here when later, and this Mac's sent when its own is later. A busy chat
   * takes nothing, and waits for the next discovery. A slot sealed under an earlier key generation holds nothing readable:
   * its revision is taken, and this Mac's read time written over it. */
  async function takeRead(accountId: number, localId: string, index: Index, entry: Entry, record: CloudRecord) {
    if (!index.current || typeof record.meta !== 'string' || !Number.isSafeInteger(record.metaRevision) || record.metaRevision === entry.metaRevision) return;
    const remote = await openRead(accountId, record.id, record.meta), local = deps.store.readAt(accountId, localId);
    if (ownerOf(accountId) !== index.identity) return;
    if (later(remote, local)) {
      if (deps.store.busy(accountId, localId)) return;
      const stamp = stampOf(accountId, localId);
      applying.add(stamp);
      try {
        deps.store.setReadAt(accountId, localId, remote!);
      } finally {
        applying.delete(stamp);
      }
    }
    // An unreadable slot holds nothing: '' is earlier than any read here, so this Mac's is written.
    Object.assign(entry, {metaRevision: record.metaRevision, metaReadAt: remote ?? ''});
    index.dirty++;
    if (later(local, remote)) queueRead(accountId, localId, index);
  }

  /** The record's snapshot, read and checked. What the record or its bytes hold that this Mac can't take is RecordRefused;
   * a failure to reach them is not. */
  async function snapshotBlob(accountId: number, blobId: string | null, size: number | null, sha256: string | null, maximum: number, signal?: AbortSignal) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > maximum || !/^[a-f0-9]{64}$/.test(sha256 ?? '') || !/^[a-f0-9-]{36}$/.test(blobId ?? '')) {
      throw new RecordRefused('Invalid encrypted session metadata.');
    }
    const response = await deps.request(accountId, 'GET', `/attachments/${blobId}/content`, {transfer: true, ...signal ? {signal} : {}});
    if (!response.ok) throw new ServiceError(response.status, 'Failed to recover encrypted session');
    const bytes = await bodyOfSize(response, size);
    if (!bytes || sha256Hex(bytes) !== sha256) throw new RecordRefused('Session backup integrity failure.');
    return bytes;
  }
  /** The response's body read as it comes into one buffer of `size` bytes, so its chunks and their join are never both
   * held; undefined for a body of any other size (one longer is let go as soon as it runs over). */
  async function bodyOfSize(response: Response, size: number) {
    const bytes = Buffer.allocUnsafe(size);
    let at = 0;
    for await (const chunk of response.body ?? []) {
      if (chunk.length > size - at) return;
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return at === size ? bytes : undefined;
  }

  async function openEnvelope(accountId: number, record: CloudRecord, key: Buffer, owner: Owner, domain: 'aux.session.v1' | 'aux.session.v2.manifest', prefetched?: () => Promise<Buffer | undefined>) {
    if (!ID.test(record.id)) throw new RecordRefused('Invalid encrypted session metadata.');
    if (record.generation !== owner.generation) throw Error('Session key generation requires recovery.');
    const aad = Buffer.from(JSON.stringify([domain, owner.userId, record.id, owner.generation]));
    const opened = (bytes: Buffer) => {
      try {
        return openedEnvelope(bytes, key, aad, owner.generation);
      } catch (error) {
        throw new RecordRefused((error as Error).message);
      }
    };
    // The envelope's bytes are held by nothing here once opened, so they can go before the plaintext is parsed.
    const plain = opened(await prefetched?.() ?? await snapshotBlob(accountId, record.blobId, record.size, record.sha256, MAX_BLOB_BYTES));
    try {
      return JSON.parse(plain.toString('utf8')) as unknown;
    } catch (error) {
      throw new RecordRefused((error as Error).message);
    } finally {
      plain.fill(0);
    }
  }

  const partContext = (owner: Owner, cloudId: string, index: number): AttachmentContext =>
    ({userId: owner.userId, generation: owner.generation, family: cloudId, kind: 'snapshot', ident: `aux.session.v2.part:${index}`});

  async function openManifest(accountId: number, record: CloudRecord, key: Buffer, owner: Owner, prefetched?: () => Promise<Buffer | undefined>): Promise<SnapshotManifest> {
    const manifest = await openEnvelope(accountId, record, key, owner, 'aux.session.v2.manifest', prefetched) as SnapshotManifest;
    if (manifest?.version !== 2 || manifest.snapshot?.version !== 1 || manifest.snapshot.session?.id !== record.id
      || !Array.isArray(record.parts) || !record.parts.length || !Array.isArray(manifest.parts) || manifest.parts.length !== record.parts.length
      || !manifest.parts.every((part, index) => part?.id === record.parts![index] && /^[a-f0-9]{64}$/.test(part.digest)
        && /^[a-f0-9]{64}$/.test(part.sha256) && Number.isSafeInteger(part.size) && part.size >= 39 && part.size <= SESSION_PART_BYTES + 38)) {
      throw new RecordRefused('Invalid large session backup manifest.');
    }
    return manifest;
  }

  async function open(accountId: number, record: CloudRecord, prefetched?: () => Promise<Buffer | undefined>): Promise<Snapshot> {
    const owner = deps.owner(accountId);
    if (!owner) throw Error('Account changed during session synchronization.');
    const key = await deps.key(accountId);
    try {
      if (!record.parts) {
        const snapshot = await openEnvelope(accountId, record, key, owner, 'aux.session.v1', prefetched) as Snapshot;
        try { return validSnapshot(snapshot, record.id); } catch (error) { throw new RecordRefused((error as Error).message); }
      }
      const manifest = await openManifest(accountId, record, key, owner, prefetched), reader = readSnapshotParts(manifest.snapshot);
      const partPrefetch = createBlobPrefetcher(
        manifest.parts.map((part, index) => ({key: index, bytes: part.size, item: part})),
        (part, signal) => snapshotBlob(accountId, part.id, part.size, part.sha256, SESSION_PART_BYTES + 38, signal),
        {concurrency: PREFETCH_PART_CONCURRENCY, maxBytes: PREFETCH_MAX_BYTES, canContinue: () => ownerOf(accountId) === owner.identity},
      );
      try {
        for (const [index, part] of manifest.parts.entries()) {
          if (ownerOf(accountId) !== owner.identity) throw Error('Account changed during session synchronization.');
          const sealed = await partPrefetch.take(index) ?? await snapshotBlob(accountId, part.id, part.size, part.sha256, SESSION_PART_BYTES + 38);
          try {
            const {bytes} = openAttachment(key, partContext(owner, record.id, index), sealed);
            try {
              if (sha256Hex(bytes) !== part.digest) throw Error('Session backup part integrity failure.');
              reader.push(bytes);
            } finally {
              bytes.fill(0);
            }
          } catch (error) {
            throw new RecordRefused((error as Error).message);
          }
        }
      } finally {
        partPrefetch.abort();
      }
      try { return validSnapshot(reader.finish(), record.id); } catch (error) { throw new RecordRefused((error as Error).message); }
    } finally {
      key.fill(0);
    }
  }

  /** A private upload (attachments.ts): an intent, the bytes to the service's own object route, then the commit. A chat backup
   * goes as its sealed envelope (`encrypted-session.json`, JSON); a sealed file or picture as `file-`/`picture-<its sha256>`
   * of the sealed type, which is all the service learns of it besides its size. */
  async function upload(accountId: number, bytes: Buffer, kind: 'session' | 'session-manifest' | 'session-part' | 'attachment' | 'picture'): Promise<{id: string; sha256: string}> {
    if (bytes.length > MAX_SEALED_BYTES) throw Error('Cloud attachment exceeds 100 MiB.');
    const sha256 = sha256Hex(bytes), envelope = kind === 'session' || kind === 'session-manifest', contentType = envelope ? 'application/json' : SEALED_TYPE;
    const name = envelope ? 'encrypted-session.json' : `${kind === 'session-part' ? 'part' : kind === 'picture' ? 'picture' : 'file'}-${sha256}`;
    const intent = await json<{id: string}>(accountId, 'POST', '/attachments/intents', {name, contentType, size: bytes.length, sha256,
      purpose: kind === 'session' ? 'attachment' : kind});
    if (!/^[a-f0-9-]{36}$/.test(intent.id ?? '')) throw Error('Invalid cloud attachment intent.');
    const target = await json<{url: string}>(accountId, 'POST', `/attachments/${intent.id}/upload-url`);
    // Only the service's own object-upload route for this intent: no other host is ever sent the bytes.
    const url = new URL(target.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== `/api/v1/attachments/${intent.id}/object-upload`) throw Error('Invalid private attachment upload origin.');
    const sent = await deps.request(accountId, 'PUT', `/attachments/${intent.id}/object-upload`, {headers: {'content-type': contentType}, body: bytes});
    if (!sent.ok) throw Error(`Private attachment upload failed (${sent.status}).`);
    const committed = await json<{id: string; sha256: string; size: number}>(accountId, 'POST', `/attachments/${intent.id}/commit`, undefined, {}, commitTimeoutMs(bytes.length));
    if (committed.id !== intent.id || committed.sha256 !== sha256 || committed.size !== bytes.length) throw Error('Private attachment commit failed integrity verification.');
    return committed;
  }

  async function supportsSnapshotParts(accountId: number, identity: string) {
    if (multipartOwners.has(identity)) return true;
    const supported = await json<{versions?: unknown}>(accountId, 'GET', '/sync/sessions/formats/snapshot').catch(error => {
      // An older Worker with just Accounts enabled pauses unknown routes before its route table can answer 404.
      if (missing(error) || (error instanceof ServiceError && error.status === 503 && error.code === 'HOSTED_PAUSED')) return null;
      throw error;
    });
    const accepted = Array.isArray(supported?.versions) && supported.versions.includes(2);
    if (accepted) multipartOwners.add(identity);
    return accepted;
  }

  async function stageSnapshot(accountId: number, index: Index, snapshot: Snapshot, revision: number | null) {
    const backup = checkedBackup(snapshot), cloudId = snapshot.session.id, owner = deps.owner(accountId)!;
    const check = () => {
      if (ownerOf(accountId) !== index.identity) throw Error('Account changed during session backup.');
    };
    check();
    const key = await deps.key(accountId);
    try {
      let plainBytes = 0;
      for (const piece of snapshotJson(backup)) {
        plainBytes += Buffer.byteLength(piece);
        if (legacyEnvelopeSize(plainBytes, owner.generation) > LEGACY_ENVELOPE_BYTES) break;
      }
      check();
      if (legacyEnvelopeSize(plainBytes, owner.generation) <= LEGACY_ENVELOPE_BYTES) {
        const blob = await upload(accountId, sealEnvelope(snapshotJson(backup), plainBytes, key, owner, cloudId, 'aux.session.v1'), 'session');
        return {blobId: blob.id, generation: owner.generation};
      }
      if (!await supportsSnapshotParts(accountId, index.identity))
        throw new Unsendable('Large chat backups require the current Aux cloud service. Local history is preserved.', 'size');
      let prior: SnapshotManifest | undefined;
      if (revision !== null) {
        const held = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${cloudId}`).catch(error => {
          if (missing(error)) return null;
          throw error;
        });
        if (held?.parts && held.revision === revision) prior = await openManifest(accountId, held, key, owner).catch(error => {
          if (error instanceof RecordRefused) return undefined;
          throw error;
        });
      }
      const parts: SnapshotPart[] = [];
      for (const bytes of snapshotParts(backup)) {
        try {
          check();
          const digest = sha256Hex(bytes), existing = prior?.parts[parts.length];
          if (existing?.digest === digest) {
            parts.push(existing);
          } else {
            const sealed = sealAttachment(key, partContext(owner, cloudId, parts.length), {}, bytes);
            const blob = await upload(accountId, sealed, 'session-part');
            parts.push({id: blob.id, sha256: blob.sha256, size: sealed.length, digest});
          }
        } finally {
          bytes.fill(0);
        }
      }
      const {rows: _rows, turns: _turns, ...header} = backup;
      const manifest: SnapshotManifest = {version: 2, snapshot: header, parts};
      check();
      const text = JSON.stringify(manifest);
      const blob = await upload(accountId, sealEnvelope([text], Buffer.byteLength(text), key, owner, cloudId, 'aux.session.v2.manifest'), 'session-manifest');
      return {blobId: blob.id, generation: owner.generation, parts: parts.map(part => part.id)};
    } finally {
      key.fill(0);
    }
  }

  /** Uploads one account may start from this Mac in a window: new pictures, and (LEGACY) the sealing of what a build before
   * sealing left readable, apart, so the upgrade never takes a new picture's place. Two Macs at both stay well inside the
   * service's 2,400 sealed uploads in ten minutes (attachments.ts `MEDIA_RATE`), which chat backups don't share. */
  const budgets = new Map<string, {from: number; used: number}>();
  const spend = (accountId: number, kind: 'picture' | 'upgrade') => {
    const now = Date.now(), stamp = `${accountId}:${kind}`, held = budgets.get(stamp);
    const budget = held && now - held.from < PICTURE_WINDOW_MS ? held : {from: now, used: 0};
    budgets.set(stamp, budget);
    return budget.used < (kind === 'picture' ? PICTURES_PER_WINDOW : UPGRADES_PER_WINDOW) ? (budget.used++, true) : false;
  };
  /** This Mac's sync key for a seal or a token (the caller wipes it), or null without one (`device_required`): then nothing is
   * uploaded and what waits keeps waiting, said once per owner until the key is back. */
  const keyless = new Set<string>();
  async function sealingKey(accountId: number): Promise<Buffer | null> {
    const identity = ownerOf(accountId), key = await deps.key(accountId).catch(() => null);
    if (!identity) {
      key?.fill(0);
      return null;
    }
    if (key) keyless.delete(identity);
    else if (!keyless.has(identity)) {
      keyless.add(identity);
      deps.log('[Aux cloud] Chat attachments wait for this Mac’s sync key; none is uploaded without it', {accountId});
    }
    return key;
  }
  const contextOf = (owner: {userId: string; generation: number}, family: string, kind: AttachmentContext['kind'], ident: string): AttachmentContext =>
    ({userId: owner.userId, generation: owner.generation, family, kind, ident});
  const tokenPath = (key: Buffer, context: AttachmentContext) => `attachments/${attachmentToken(key, context)}`;
  /** The sealed file or picture the family's attachments hold at its token, opened; null when they hold none there. */
  async function sealedFile(accountId: number, key: Buffer, context: AttachmentContext, check?: () => void) {
    const found = await boundFile(accountId, context.family, tokenPath(key, context), check);
    if (!found) return null;
    if (found.record.mimeType !== SEALED_TYPE) throw Error(ATTACHMENT_TEXT.metadata);
    try {
      return {...openAttachment(key, context, found.bytes), record: found.record};
    } catch {
      throw Error(ATTACHMENT_TEXT.integrity);
    }
  }
  /** A picture the family's attachments hold, sealed at its token; LEGACY: else readable at `attachments/picture-<sha256>`.
   * `key` null: only the readable one can be read. */
  async function pictureFile(accountId: number, key: Buffer | null, owner: Owner | null, family: string, sha256: string) {
    if (key && owner) {
      const sealed = await sealedFile(accountId, key, contextOf(owner, family, 'picture', sha256));
      if (sealed) return {bytes: sealed.bytes, legacy: false};
    }
    const file = await boundFile(accountId, family, picturePath(sha256));
    return file && file.record.mimeType !== SEALED_TYPE && file.record.sha256 === sha256 ? {bytes: file.bytes, legacy: true} : null;
  }
  /** Binds each tool picture of the snapshot that this Mac has the bytes of to the chat's attachments (`origin`'s, which every
   * copy of the chat shares while its family lives), sealed, each once: `bound` holds those already bound, and takes each as
   * it is (`onBound` records it), and one the service already holds at its token is taken without an upload. Paced within
   * the account's rate; what the pace, the service's storage, a refusal or a missing key leaves goes later (`owed`, `full`
   * for the storage). `gone`: the family is deleted on the service (410), so nothing can be bound to it. Never throws for a
   * picture. LEGACY: `legacy.unsealed` are pictures the family may hold readable: each goes at the upgrade's pace, and once it
   * is bound sealed this Mac looks for its readable twin, which `legacy.readable` takes when it is there. */
  async function sendPictures(accountId: number, origin: string, snapshot: Snapshot, bound: Set<string>, onBound: () => void = () => {},
    legacy?: {unsealed: Set<string>; readable: Set<string>}) {
    const route = `/attachment-sessions/${encodeURIComponent(origin)}/files`, outcome = {owed: false, full: false, gone: false}, owner = deps.owner(accountId);
    let key: Buffer | null | undefined;
    try {
      for (const part of toolParts(snapshot.rows)) {
        if (!isPicture(part)) continue;
        const bytes = pictureBytes(part), sha256 = sha256Hex(bytes);
        if (bound.has(sha256)) continue;
        if (key === undefined) key = owner && await sealingKey(accountId);
        if (!key || !owner) return {...outcome, owed: true};
        const context = contextOf(owner, origin, 'picture', sha256), at = tokenPath(key, context);
        try {
          const held = await json(accountId, 'GET', `${route}?path=${encodeURIComponent(at)}`).catch(error => {
            if (missing(error)) return undefined;
            throw error;
          });
          const upgrading = !!legacy?.unsealed.has(sha256);
          if (!held) {
            if (!spend(accountId, upgrading ? 'upgrade' : 'picture')) return {...outcome, owed: true};
            // Its own kind on the service (migration 029): counted by its bytes, never against the account's 10,000 files.
            const blob = await upload(accountId, sealAttachment(key, context, {}, bytes), 'picture');
            await json(accountId, 'PUT', route, {localPath: at, attachmentId: at.slice(12), blobId: blob.id});
          }
          // LEGACY: whether its readable twin is there, seen, so it can go once every Mac seals (`retireReadable`).
          if (upgrading) {
            if (await json(accountId, 'GET', `${route}?path=${encodeURIComponent(picturePath(sha256))}`).catch(error => {
              if (missing(error)) return undefined;
              throw error;
            })) legacy!.readable.add(picturePath(sha256));
            legacy!.unsealed.delete(sha256);
          }
          bound.add(sha256);
          onBound();
        } catch (error) {
          const code = error instanceof ServiceError ? error.code : undefined;
          if (code === 'SESSION_BACKUP_DELETED') return {...outcome, gone: true};
          deps.log('[Aux cloud] A chat picture waits for a later pass', {accountId, error: (error as Error).message, code});
          // A Worker without migration 029 refuses the kind (400), and one from before sealing the sealed type: it waits like
          // any other refusal.
          return {...outcome, owed: true, full: code === 'STORAGE_QUOTA'};
        }
      }
      return outcome;
    } finally {
      key?.fill(0);
    }
  }
  /** Says in Settings whether the chat's pictures wait for room in the account's storage. */
  function owePictures(accountId: number, id: string, index: Index, {full}: {full: boolean}) {
    const stamp = stampOf(accountId, id), had = picturesFull.has(stamp);
    if (full) picturesFull.set(stamp, {accountId, identity: index.identity});
    else picturesFull.delete(stamp);
    if (had !== full) reportWaiting(accountId, index);
  }
  /** Chats whose pictures a minute poll looks at, at most; and when one that made no progress is tried again, from a minute,
   * doubling to six hours, by stamp. A change of the chat's own (its backup) tries it at the next poll. */
  const PICTURE_CHATS_PER_POLL = 50, PICTURE_RETRY_MS = [60_000, 6 * 60 * 60_000] as const;
  /** LEGACY: an entry's readable bookkeeping as sets, and back (an empty one dropped). */
  const trackOf = (holder: {unsealed?: string[]; readable?: string[]}) => ({unsealed: new Set(holder.unsealed ?? []), readable: new Set(holder.readable ?? [])});
  function keepTrack(holder: {unsealed?: string[]; readable?: string[]}, track: {unsealed: Set<string>; readable: Set<string>}) {
    for (const field of ['unsealed', 'readable'] as const) {
      if (track[field].size) holder[field] = [...track[field]].sort();
      else delete holder[field];
    }
  }
  const pictureTries = new Map<string, {at: number; delay: number}>();
  /** The minute poll's picture work, in the account's queue: pictures owed are bound, pictures missing here are fetched (and
   * written into the chat, which holds what the cloud has either way), and, once, every chat a build before 709 restored is
   * looked at for pictures it names (`pictureScan`, the last id looked at, kept with the index). */
  async function retryPictures(accountId: number, index: Index) {
    const entries = Object.entries(index.sessions).filter(([, entry]) => !entry.deleted && !entry.pendingDelete);
    if (index.pictureScan !== true) {
      const next = entries.filter(([id, entry]) => entry.revision !== null && id > (index.pictureScan ?? '')).sort(([left], [right]) => left < right ? -1 : 1).slice(0, PICTURE_CHATS_PER_POLL);
      for (const [id, entry] of next) {
        const snapshot = await snapshotOf(accountId, id);
        if (snapshot && toolParts(snapshot.rows).some(isPictureRef)) entry.picturesMissing = true;
      }
      // With no chat to look at there is nothing to keep: the look is redone, at no cost, after a start.
      index.pictureScan = next.length < PICTURE_CHATS_PER_POLL ? true : next.at(-1)![0];
      if (next.length) index.dirty++;
    }
    // LEGACY: each step's failure is its own, logged: the rest of the poll goes on and the index is still written.
    const contained = (step: string, work: () => Promise<unknown>) => work().catch(error => deps.log(`[Aux cloud] ${step} waits for the next poll`, {accountId, error: (error as Error).message}));
    if (index.attachmentScan !== true && deps.readAttachment) await contained('The look for readable attachments', () => scanAttachments(accountId, index, entries));
    await contained('Removing readable attachments', () => retireReadable(accountId, index, entries));
    if (index.orphans?.length) await contained('An unused chat picture', () => forgetOrphans(accountId, index));
    // The chats whose pictures wait, the longest-waiting first; one that made no progress is tried again later each time.
    const now = Date.now(), stamp = (id: string) => stampOf(accountId, id);
    const waiting = entries.filter(([id, entry]) => (entry.picturesOwed || entry.picturesMissing) && (pictureTries.get(stamp(id))?.at ?? 0) <= now)
      .sort(([left], [right]) => (pictureTries.get(stamp(left))?.at ?? 0) - (pictureTries.get(stamp(right))?.at ?? 0)).slice(0, PICTURE_CHATS_PER_POLL);
    for (const [id, entry] of waiting) {
      if (ownerOf(accountId) !== index.identity) return;
      if (deps.store.busy(accountId, id) || !await replayMoves(accountId, index, id)) continue;
      const captured = await stableSnapshotOf(accountId, id), snapshot = captured?.snapshot, origin = entry.originSessionId || id;
      if (!snapshot || ownerOf(accountId) !== index.identity) continue;
      const before = JSON.stringify([entry.pictures, entry.picturesOwed, entry.picturesMissing]);
      if (entry.picturesOwed) {
        const bound = new Set(entry.pictures ?? []), track = trackOf(entry), outcome = await sendPictures(accountId, origin, snapshot, bound, undefined, track);
        entry.pictures = [...bound].sort();
        keepTrack(entry, track);
        if (!outcome.owed) delete entry.picturesOwed;
        owePictures(accountId, id, index, outcome);
      }
      if (entry.picturesMissing) {
        const legacy = new Set<string>(), whole = await withPictures(accountId, snapshot, origin, snapshot.rows, legacy);
        const fetched = whole.rows !== snapshot.rows;
        // Written only over the chat as it was read, with nothing awaited between the check and the write: a row added
        // meanwhile (the person's message, a run) means the next poll tries again.
        if (fetched && deps.store.syncState(accountId, id) === captured!.state && !deps.store.busy(accountId, id)) {
          applying.add(stamp(id));
          try {
            const moving = journalMoves(accountId, index, id, movesOf(whole.rows));
            deps.store.rewriteRows(accountId, id, whole.rows, snapshot.turns);
            moving.start();
          } finally {
            applying.delete(stamp(id));
          }
          // LEGACY: a readable picture now here is owed sealed.
          if (legacy.size) [entry.pictures, entry.unsealed, entry.picturesOwed] = [(entry.pictures ?? []).filter(sha => !legacy.has(sha)), [...new Set([...entry.unsealed ?? [], ...legacy])].sort(), true];
          if (!toolParts(whole.rows).some(isPictureRef)) delete entry.picturesMissing;
        } else if (!fetched && !toolParts(snapshot.rows).some(isPictureRef)) delete entry.picturesMissing;
      }
      const moved = JSON.stringify([entry.pictures, entry.picturesOwed, entry.picturesMissing]) !== before, tried = pictureTries.get(stamp(id));
      if (moved || (!entry.picturesOwed && !entry.picturesMissing)) pictureTries.delete(stamp(id));
      else {
        const delay = Math.min(Math.max((tried?.delay ?? 0) * 2, PICTURE_RETRY_MS[0]), PICTURE_RETRY_MS[1]);
        pictureTries.set(stamp(id), {at: now + delay, delay});
      }
      index.dirty++;
    }
    if (index.dirty) await save(index);
  }
  /** LEGACY: the one look through every synced chat for files a build before sealing bound readable, at most 50 chats a poll:
   * each this Mac has a copy of is journaled for its sealed backup (`upgrade`), which the minute retry sends outside the
   * account's queue at the upgrade's pace (`retryAttachments`); one it has none of is sealed by the Mac that restores it. It
   * holds while the upgrades it journaled are not yet sent, so the account's storage filling stops it. Waits for the key. */
  async function scanAttachments(accountId: number, index: Index, entries: [string, Entry][]) {
    if (upgrading(index.identity) >= UPGRADE_FILES_PER_POLL || !deps.readAttachment) return;
    const probe = await sealingKey(accountId);
    if (!probe) return;
    probe.fill(0);
    const next = entries.filter(([id, entry]) => entry.revision !== null && id > (index.attachmentScan || '')).sort(([left], [right]) => left < right ? -1 : 1).slice(0, PICTURE_CHATS_PER_POLL);
    let journaled = 0, last: string | undefined;
    try {
      for (const [id, entry] of next) {
        if (ownerOf(accountId) !== index.identity) return;
        const snapshot = await snapshotOf(accountId, id), route = `/attachment-sessions/${encodeURIComponent(entry.originSessionId && ID.test(entry.originSessionId) ? entry.originSessionId : id)}/files`;
        for (const attachment of snapshot ? attachedFiles(snapshot) : []) {
          const held = await json(accountId, 'GET', `${route}?path=${encodeURIComponent(storedAttachmentPath(attachment.path)!)}`).catch(error => {
            if (missing(error)) return undefined;
            throw error;
          });
          if (held && journalAttachment(accountId, {id}, attachment, true)) journaled++;
        }
        last = id;
        if (journaled >= UPGRADE_FILES_PER_POLL) break;
      }
    } finally {
      const done = !next.length || (next.length < PICTURE_CHATS_PER_POLL && last === next.at(-1)![0]);
      index.attachmentScan = done ? true : last ?? index.attachmentScan ?? '';
      index.dirty++;
    }
  }
  async function readableState(accountId: number, route: string, at: string, twin: string): Promise<'there' | 'retired' | 'deleted' | 'unknown'> {
    const response = await deps.request(accountId, 'GET', `${route}?path=${encodeURIComponent(at)}&twin=${encodeURIComponent(twin)}`, {headers: {'Cache-Control': 'no-cache'}});
    if (response.ok) return 'there';
    if (response.status !== 404) throw new ServiceError(response.status, 'Cloud attachment lookup failed');
    const retired = ((await response.json().catch(() => ({}))) as {error?: {retired?: unknown}}).error?.retired;
    return retired === true ? 'retired' : retired === false ? 'deleted' : 'unknown';
  }
  /** LEGACY: when each chat's readable twins were last looked at, by stamp; a chat is looked at once an hour, at most 50 a poll. */
  const READABLE_EVERY_MS = 60 * 60_000, readableLooked = new Map<string, number>();
  /** LEGACY: the readable bindings this Mac saw beside their sealed twins (`readable`). Once every other Mac seals, each is
   * retired through the service (`…/files/retire`), which removes it only while its sealed twin is bound and records that it
   * did. Until then each stays for the builds before sealing. One the service says is gone and not retired was deleted by the
   * person (a build before sealing removes only it), so its sealed twin goes too; one retired, or one a Worker before this
   * can't say of, never takes a sealed copy with it. */
  async function retireReadable(accountId: number, index: Index, entries: [string, Entry][]) {
    const now = Date.now(), held = entries.filter(([id, entry]) => entry.readable?.length && entry.revision !== null && (readableLooked.get(stampOf(accountId, id)) ?? 0) + READABLE_EVERY_MS <= now)
      .slice(0, PICTURE_CHATS_PER_POLL);
    if (!held.length) return;
    const retire = await deps.readableRetired?.(accountId).catch(() => false) ?? false, key = await sealingKey(accountId), owner = deps.owner(accountId);
    if (!key || !owner) {
      key?.fill(0);
      return;
    }
    try {
      for (const [id, entry] of held) {
        if (ownerOf(accountId) !== index.identity) return;
        const family = entry.originSessionId && ID.test(entry.originSessionId) ? entry.originSessionId : id, route = `/attachment-sessions/${encodeURIComponent(family)}/files`;
        for (const at of [...entry.readable!]) {
          const picture = /^attachments\/picture-([a-f0-9]{64})$/.exec(at)?.[1], twin = tokenPath(key, contextOf(owner, family, picture ? 'picture' : 'file', picture ?? at));
          let state: Awaited<ReturnType<typeof readableState>>;
          if (retire) {
            const reply = await json<{removed?: unknown; retired?: unknown}>(accountId, 'POST', `${route}/retire`, {localPath: at, sealedPath: twin}).catch(error => {
              // A Worker before this, or a sealed twin no longer bound here: the readable one stays.
              if (missing(error) || (error instanceof ServiceError && error.code === 'SEALED_TWIN_MISSING')) return null;
              throw error;
            });
            if (!reply) continue;
            state = reply.retired === true ? 'retired' : 'deleted';
          } else state = await readableState(accountId, route, at, twin);
          if (state === 'there' || state === 'unknown') continue;
          if (state === 'deleted') {
            await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(twin)}`);
            deps.log('[Aux cloud] An attachment the person deleted on another Mac is removed from the cloud', {accountId, sessionId: id});
            if (picture && entry.pictures) entry.pictures = entry.pictures.filter(sha => sha !== picture);
          }
          entry.readable = entry.readable!.filter(path => path !== at);
          index.dirty++;
        }
        if (!entry.readable!.length) delete entry.readable;
        readableLooked.set(stampOf(accountId, id), now);
      }
    } finally {
      key.fill(0);
    }
  }
  /** A never-published copy's sealed pictures, removed once this Mac has the key again. */
  async function forgetOrphans(accountId: number, index: Index) {
    const key = await sealingKey(accountId), owner = deps.owner(accountId);
    if (!key || !owner) {
      key?.fill(0);
      return;
    }
    try {
      for (const orphan of [...index.orphans!]) {
        for (const sha256 of orphan.pictures) await json(accountId, 'DELETE', `/attachment-sessions/${encodeURIComponent(orphan.family)}/files?path=${encodeURIComponent(tokenPath(key, contextOf(owner, orphan.family, 'picture', sha256)))}`);
        index.orphans = index.orphans!.filter(held => held !== orphan);
        index.dirty++;
      }
    } finally {
      key.fill(0);
    }
  }
  /** The snapshot with each tool picture it names put back: this Mac's own when it has it (`here`, the chat's rows here), else
   * the chat's attachment on the service. One the service can't give stays named, as its line of text. `legacy` takes each
   * picture that came readable (LEGACY), for this Mac to seal. Never throws. */
  async function withPictures(accountId: number, snapshot: Snapshot, namespace: string, here: Row[] = [], legacy?: Set<string>) {
    if (!toolParts(snapshot.rows).some(isPictureRef)) return snapshot;
    const found = new Map<string, string | null>(toolParts(here).filter(isPicture).map(part => [sha256Hex(pictureBytes(part)), part.data] as const));
    const needed: string[] = [], seen = new Set<string>();
    for (const part of toolParts(snapshot.rows)) {
      if (isPictureRef(part) && !found.has(part.picture.sha256) && !seen.has(part.picture.sha256)) {
        seen.add(part.picture.sha256);
        needed.push(part.picture.sha256);
      }
    }
    if (needed.length) {
      const owner = deps.owner(accountId), key = await sealingKey(accountId);
      // Each picture as the text it is put back as, its bytes let go as it comes: never every picture held twice.
      const fetched = new Map<string, {data: string; legacy: boolean} | null>();
      try {
        let next = 0;
        const worker = async () => {
          while (next < needed.length) {
            if (owner && ownerOf(accountId) !== owner.identity) return;
            const sha256 = needed[next++]!;
            // One the service can't give now (none there, unreadable, the service unreachable) stays named, fetched again later.
            const file = await pictureFile(accountId, key, owner, namespace, sha256).catch(error => void deps.log('[Aux cloud] A chat picture is fetched again later', {accountId, error: (error as Error).message}));
            fetched.set(sha256, file ? {data: file.bytes.toString('base64'), legacy: file.legacy} : null);
          }
        };
        await Promise.all(Array.from({length: Math.min(PICTURE_PREFETCH_CONCURRENCY, needed.length)}, worker));
      } finally {
        key?.fill(0);
      }
      for (const sha256 of needed) {
        const file = fetched.get(sha256);
        if (file?.legacy) legacy?.add(sha256);
        found.set(sha256, file ? file.data : null);
      }
    }
    let changed = false;
    const rows = snapshot.rows.map(row => {
      const content = row.msg.content;
      if (row.msg.role !== 'toolResult' || !Array.isArray(content) || !content.some(isPictureRef)) return row;
      let rowChanged = false;
      const nextContent = content.map(part => {
        if (!isPictureRef(part)) return part;
        const data = found.get(part.picture.sha256);
        if (!data) return part;
        rowChanged = true;
        return {...part.picture.part, data};
      });
      if (!rowChanged) return row;
      changed = true;
      return {...row, msg: {...row.msg, content: nextContent}};
    });
    return changed ? {...snapshot, rows} : snapshot;
  }

  /** Publishes the chat as `cloudId`, at `revision` (null for a new record). */
  async function publish(accountId: number, index: Index, snapshot: Snapshot, cloudId: string, revision: number | null, origin: string, sending?: (content: string) => Promise<void>) {
    // This Mac's chat published as a conflict copy carries the mark; a chat restored beside another (`-restored-`) does not.
    const copy: Snapshot = {...snapshot, session: {...snapshot.session, id: cloudId,
      parentId: (snapshot.session.parentId && index.sessions[snapshot.session.parentId]?.cloudId) ?? snapshot.session.parentId,
      title: conflictTitle(snapshot.session.title, cloudId !== snapshot.session.id && CONFLICT_ID.test(cloudId))}, originSessionId: origin};
    // What is sent, as a backup holds it, said before it goes (a copy keeps it, to know its own upload again).
    await sending?.(contentOf(copy));
    const body = await stageSnapshot(accountId, index, copy, revision);
    if (ownerOf(accountId) !== index.identity) throw Error('Account changed during session backup.');
    return json<CloudRecord>(accountId, 'PUT', `/sync/sessions/${cloudId}`, body, {
      ...SNAPSHOT_PROTOCOL, 'X-Aux-Attachment-Session-Id': origin, ...revision === null ? {'X-Aux-If-None-Match': '*'} : {'X-Aux-If-Match': `"${revision}"`},
    });
  }

  const limitError = () => new ServiceError(409, 'The account holds the most chats it can back up.', SESSION_LIMIT);
  const atLimit = (error: unknown) => error instanceof ServiceError && (error.code === SESSION_LIMIT || error.code === SESSION_ROWS_LIMIT);
  /** A new record would be refused: none is uploaded while the service is known to be full. */
  const assertRoom = (index: Index) => {
    if (limits.has(index.identity)) throw limitError();
  };
  /** A new record's id is fresh (a conflict copy's), so a 412 for it is 701's answer at the limit. A current service answers
   * its limit with 409 alone, and a 412 there is a write that lost a race, retried as any failure is. */
  const freshRefusal = (index: Index) => (error: unknown) => {
    throw error instanceof ServiceError && error.status === 412 && !index.current ? limitError() : error;
  };
  const reportLimit = (accountId: number, index: Index) => deps.progress?.chatLimit?.(accountId, index,
    limits.has(index.identity) ? [...refused.values()].filter(chat => chat.accountId === accountId && chat.identity === index.identity).length : null);
  function reachLimit(accountId: number, index: Index, error: unknown) {
    if (!limits.has(index.identity)) {
      limits.set(index.identity, (error as ServiceError).code ?? SESSION_LIMIT);
      deps.log('[Aux cloud] The account holds the most chats it can back up; new chats stay on this Mac', {accountId});
    }
    reportLimit(accountId, index);
  }
  /** There may be room again: one refused chat is offered, and the rest follow once it is taken. */
  function roomAgain(accountId: number, index: Index) {
    if (!limits.delete(index.identity)) return;
    reportLimit(accountId, index);
    const first = [...refused.values()].find(chat => chat.identity === index.identity);
    if (first) queueBackup(first.accountId, first.id);
  }
  function taken(accountId: number, id: string, index: Index) {
    if (!refused.delete(stampOf(accountId, id))) return;
    reportLimit(accountId, index);
    for (const chat of refused.values()) if (chat.identity === index.identity && !limits.has(index.identity)) queueBackup(chat.accountId, chat.id);
  }

  /** Backs the chat up when it changed since its last backup; a record someone else changed first gets a conflict copy. */
  async function persist(accountId: number, id: string, index: Index) {
    const identity = index.identity;
    if (ownerOf(accountId) !== identity || applying.has(stampOf(accountId, id))) return;
    const known = index.sessions[id], initial = deps.store.syncState(accountId, id);
    if (initial === null || known?.pendingDelete || known?.deleted) return;
    // A read here goes in the record's metadata slot, without the transcript, with the other reads of the next few seconds. An
    // entry from before the slot (or before 702) takes the read time here as what the cloud holds: its last backup carried it.
    if (known && index.current && known.revision !== null) {
      const readAt = deps.store.readAt(accountId, id) ?? undefined;
      if (known.metaReadAt === undefined) [known.metaReadAt, index.dirty] = [readAt, index.dirty + 1];
      else if (later(readAt, known.metaReadAt)) queueRead(accountId, id, index);
    }
    const stamp = stampOf(accountId, id);
    const blocked = tooLarge.get(stamp);
    if (known?.localState === initial || (blocked?.state === initial &&
      (blocked.reason === 'unreadable' || !await supportsSnapshotParts(accountId, identity)))) return;
    await recoverRestores(accountId, index, id);
    const captured = await syncedSnapshotOf(accountId, id, index);
    if (ownerOf(accountId) !== identity) return;
    if (!captured) {
      queueBackup(accountId, id);
      return false;
    }
    const {snapshot: view, state: capturedState} = captured;
    if (!view || capturedState === null) return;
    const entry = index.sessions[id] ?? {cloudId: id, revision: null};
    if (unchanged(entry, view)) {
      if (entry.localState !== capturedState || entry.backupDigest !== contentOf(view)) {
        index.sessions[id] = synced(entry, view, capturedState);
        await save(index);
      }
      return;
    }
    // A change of the person's. A Project deleted elsewhere is held only so its unlinking here is no change: what is sent is
    // in none.
    const snapshot = entry.desiredProjectGone && view.session.projectId === entry.desiredProjectId ? {...view, session: {...view.session, projectId: null}} : view;
    const {desiredProjectId: _held, desiredProjectGone: _gone, ...unheld} = entry;
    const held = !entry.desiredProjectGone && entry.desiredProjectId && snapshot.session.projectId === entry.desiredProjectId ? {desiredProjectId: entry.desiredProjectId} : {};
    const digest = contentOf(snapshot);
    const rememberUnsendable = (error: Unsendable) => {
      if (!tooLarge.has(stamp)) deps.log('[Aux cloud] Chat not backed up yet; local history preserved', {accountId, sessionId: id, error: error.message});
      tooLarge.set(stamp, {accountId, id, identity, state: capturedState, reason: error.reason});
      return reportWaiting(accountId, index);
    };
    // Checked before anything is asked of the service: invalid history stays here until its next change.
    try {
      checkedBackup(snapshot);
    } catch (error) {
      if (!(error instanceof Unsendable)) throw error;
      return rememberUnsendable(error);
    }
    if (tooLarge.delete(stamp)) reportWaiting(accountId, index);
    const own = entry.originSessionId || id;
    let cloudId = entry.cloudId || id, revision = entry.revision ?? null, origin = own;
    // A conflict copy is chosen once, kept in the entry before anything of it is uploaded, so a try that fails is taken up by
    // the next under the same id and family; one for a chat deleted elsewhere is a family of its own (its own attachments).
    let copy = entry.pendingCopy;
    const goAsCopy = async (family: boolean) => {
      copy = {id: copy?.id ?? conflictId(id), ...family || copy?.family ? {family: true as const} : {}, ...copy?.pictures ? {pictures: copy.pictures} : {}, ...copy?.sent ? {sent: copy.sent} : {},
        ...carried(copy)};
      index.sessions[id] = Object.assign(entry, {pendingCopy: copy});
      await save(index);
      [cloudId, revision, origin] = [copy.id, null, copy.family ? copy.id : own];
    };
    // A copy that someone else changed, or deleted, once it was up: this chat goes as a further one, of its own.
    const furtherCopy = async () => {
      copy = undefined;
      await goAsCopy(true);
    };
    /** What a try of the copy sends, kept before it goes. */
    const sending = async (content: string) => {
      if (!copy || cloudId !== copy.id) return;
      copy.sent = [...copy.sent ?? [], content].slice(-8);
      index.sessions[id] = Object.assign(entry, {pendingCopy: copy});
      await save(index);
    };
    if (copy) [cloudId, revision, origin] = [copy.id, null, copy.family ? copy.id : own];
    else if (revision === null) {
      // Never published from here: an equal copy already there is adopted, anything else (one this Mac can't read too) is
      // another Mac's.
      try {
        const remote = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${cloudId}`);
        const theirs = remote.deletedAt ? undefined : await open(accountId, remote).catch(error => {
          if (error instanceof RecordRefused) return undefined;
          throw error;
        });
        if (theirs && contentOf(theirs) === digest) {
          index.sessions[id] = {...synced({...unheld, ...held}, snapshot, capturedState), cloudId, revision: remote.revision, pictures: boundPictures(theirs),
            metaReadAt: latest(entry.metaReadAt, theirs.session.readAt)};
          await save(index);
          retryChatAttachments(accountId, id, identity);
          return;
        }
        await goAsCopy(!!remote.deletedAt);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    // Its pictures first, so another Mac restoring the backup finds them; what can't go now goes later, and the transcript
    // goes regardless, naming them. A family deleted on the service meanwhile takes nothing: this one then goes as its own.
    const bound = new Set<string>();
    // LEGACY: the family's readable bookkeeping, the chat's own or its copy's.
    const holder = () => origin === own ? entry : copy!;
    const sendAll = async () => {
      bound.clear();
      for (const sha of holder().pictures ?? []) bound.add(sha);
      const track = trackOf(holder());
      try {
        return await sendPictures(accountId, origin, snapshot, bound, () => {
          holder().pictures = [...bound].sort();
          keepTrack(holder(), track);
          index.dirty++;
        }, track);
      } finally {
        keepTrack(holder(), track);
      }
    };
    let pictures = await sendAll();
    if (pictures.gone) {
      await goAsCopy(true);
      pictures = await sendAll();
    }
    let remote: CloudRecord;
    try {
      try {
        if (revision === null) assertRoom(index);
        // A 412 is read below, where the record it met says what it was (701's answer at its limit when there is none).
        remote = await publish(accountId, index, snapshot, cloudId, revision, origin, sending);
      } catch (error) {
        if (!(error instanceof ServiceError && error.status === 412)) throw error;
        const now = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${cloudId}`).catch(lookup => {
          if (missing(lookup)) return undefined;
          throw lookup;
        });
        // No record there at all: no conflict, only 701's answer at its limit (or a race, tried again).
        if (!now) freshRefusal(index)(error);
        if (copy && cloudId === copy.id) {
          // The copy's id is taken. Only this Mac's own earlier upload, whose answer was lost, is taken as published, and gone
          // over: still at its first revision, holding what a try of this Mac sent. Any other (another Mac restored and
          // changed it, or deleted it) is someone else's: this chat goes as a further copy, of its own.
          const theirs = !now!.deletedAt && now!.revision === 1 && copy.sent?.length ? await open(accountId, now!).catch(refusal => {
            if (refusal instanceof RecordRefused) return undefined;
            throw refusal;
          }) : undefined;
          if (theirs && copy.sent!.includes(contentOf(theirs))) remote = await publish(accountId, index, snapshot, cloudId, now!.revision, origin);
          else {
            await furtherCopy();
            pictures = await sendAll();
            assertRoom(index);
            remote = await publish(accountId, index, snapshot, cloudId, null, origin, sending).catch(freshRefusal(index));
          }
        } else {
          // Changed elsewhere first: kept as a copy, in a family of its own when the change was the chat's deletion.
          await goAsCopy(!!now?.deletedAt);
          if (origin !== own) pictures = await sendAll();
          assertRoom(index);
          remote = await publish(accountId, index, snapshot, cloudId, null, origin, sending).catch(freshRefusal(index));
        }
      }
    } catch (error) {
      if (error instanceof Unsendable) return rememberUnsendable(error);
      if (!atLimit(error)) throw error;
      // Not an error to retry each minute: kept here, and said in Settings, until there may be room.
      refused.set(stampOf(accountId, id), {accountId, id, identity});
      return reachLimit(accountId, index, error);
    }
    // The backup carries the read time; the slot's revision stays with the record (a new conflict copy has none). A Project
    // not here yet stays held while the chat is in none here.
    index.sessions[id] = {...synced({cloudId, revision: remote.revision, originSessionId: origin, ...held, pictures: [...bound, ...boundPictures(snapshot)].sort(),
      ...pictures.owed ? {picturesOwed: true} : {}, ...carried(holder()),
      ...cloudId === entry.cloudId && entry.metaRevision !== undefined ? {metaRevision: entry.metaRevision} : {}}, snapshot, capturedState),
      metaReadAt: cloudId === entry.cloudId ? latest(entry.metaReadAt, snapshot.session.readAt) : snapshot.session.readAt};
    owePictures(accountId, id, index, pictures);
    pictureTries.delete(stampOf(accountId, id));
    await save(index);
    // A family of its own: the files the person attached go into it from this Mac's copies, as the old one is gone.
    if (origin !== (entry.originSessionId || id)) await rebindAttachments(accountId, id, snapshot);
    if (entry.revision === null || entry.cloudId !== cloudId) retryChatAttachments(accountId, id, identity);
    taken(accountId, id, index);
  }

  /** Sends a deletion: a record changed elsewhere since this Mac saw it is kept first as a conflict copy. */
  async function flushDeletion(accountId: number, id: string, index: Index) {
    if (ownerOf(accountId) !== index.identity) throw Error('Account changed during deletion synchronization.');
    const entry = index.sessions[id];
    if (!entry?.pendingDelete) return;
    let remote: CloudRecord | undefined;
    try {
      remote = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${entry.cloudId}`);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (remote && !remote.deletedAt && remote.revision !== entry.revision) {
      // Keeping that work needs room for its copy: while the service is full the deletion waits, and nothing is downloaded.
      if (entry.deleteConflict?.revision === remote.revision) assertRoom(index);
      const aside = index.setAside[entry.cloudId];
      if (aside?.revision === remote.revision && !asideDue(index, aside)) return;
      let copy: Snapshot;
      try {
        copy = await open(accountId, remote);
      } catch (error) {
        if (!(error instanceof RecordRefused)) throw error;
        deps.log('[Aux cloud] Chat deletion waits: newer work elsewhere can’t be read here', {accountId, sessionId: id, error: error.message});
        index.setAside[entry.cloudId] = {revision: remote.revision, at: Date.now()};
        await save(index);
        return reportWaiting(accountId, index);
      }
      if (entry.deleteConflict?.revision !== remote.revision) {
        entry.deleteConflict = {revision: remote.revision, id: conflictId(id)};
        await save(index);
      }
      const copyId = entry.deleteConflict.id;
      copy.session.id = copyId;
      copy.session.title = conflictTitle(copy.session.title, true);
      copy.originSessionId = copy.originSessionId || entry.originSessionId || id;
      let copied: CloudRecord | undefined;
      try {
        copied = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${copyId}`);
      } catch (error) {
        if (!missing(error)) throw error;
      }
      if (!copied) {
        try {
          assertRoom(index);
          // The newer work's pictures are kept with it before the deletion goes: one that can't go now holds the deletion back.
          const sent = await sendPictures(accountId, copy.originSessionId, copy, new Set());
          if (sent.owed || sent.gone) throw Error('Deletion waits until the newer work’s pictures are kept.');
          const body = await stageSnapshot(accountId, index, copy, null);
          copied = await json<CloudRecord>(accountId, 'PUT', `/sync/sessions/${copyId}`, body,
            {...SNAPSHOT_PROTOCOL, 'X-Aux-If-None-Match': '*', 'X-Aux-Attachment-Session-Id': copy.originSessionId}).catch(freshRefusal(index));
        } catch (error) {
          if (atLimit(error)) reachLimit(accountId, index, error);
          throw error;
        }
      }
      if (copied.deletedAt) throw Error('Deletion conflict copy was removed; newer remote history preserved.');
      // Compared as a backup holds it: the copy was sealed in that form.
      if (contentOf(await open(accountId, copied)) !== contentOf(copy)) throw Error('Deletion conflict copy verification failed.');
    }
    if (index.setAside[entry.cloudId]) {
      delete index.setAside[entry.cloudId];
      reportWaiting(accountId, index);
    }
    const result = remote?.deletedAt ? remote
      : remote ? await json<CloudRecord>(accountId, 'DELETE', `/sync/sessions/${entry.cloudId}`, undefined, {'X-Aux-If-Match': `"${remote.revision}"`})
        : await tombstone(accountId, entry.cloudId);
    Object.assign(entry, {revision: result?.revision ?? entry.revision, pendingDelete: false, deleted: true});
    await save(index);
    deps.write(() => rmSync(deleteJournal(accountId, id, index.identity), {force: true}));
    // A deletion frees a place only where tombstones don't count.
    if (remote && !remote.deletedAt && index.current && limits.get(index.identity) === SESSION_LIMIT) roomAgain(accountId, index);
  }
  /** The deletion of a chat the service has no record of, kept as its tombstone. The service refuses a new tombstone past its
   * bound on records (`SESSION_ROWS_LIMIT`; 701's with 412 at its limit): with still no record there, there is nothing on the
   * service to delete, and the deletion is done (undefined). A record that appeared meanwhile is another Mac's work, and waits
   * for the next pass. */
  async function tombstone(accountId: number, cloudId: string) {
    try {
      return await json<CloudRecord>(accountId, 'DELETE', `/sync/sessions/${cloudId}`, undefined, {'X-Aux-If-None-Match': '*'});
    } catch (error) {
      if (!(error instanceof ServiceError && (error.status === 412 || error.code === SESSION_LIMIT || error.code === SESSION_ROWS_LIMIT))) throw error;
      const now = await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${cloudId}`).catch(lookup => {
        if (missing(lookup)) return undefined;
        throw lookup;
      });
      if (now) throw error;
      return undefined;
    }
  }
  const deleteJournal = (accountId: number, id: string, identity: string) => path.join(deps.syncDir(accountId), `cloud-delete-${sha256Hex(Buffer.from(`${identity}\0${id}`))}.json`);
  const restoreJournal = (accountId: number, id: string, identity: string) => path.join(deps.syncDir(accountId), `cloud-restore-${sha256Hex(Buffer.from(`${identity}\0${id}`))}.json`);
  const doneJournal = (journal: string) => path.join(path.dirname(journal), path.basename(journal).replace(/^cloud-restore-/, 'cloud-restored-'));
  /** Restores under way in this process: their journals are no crash's to undo. */
  const restoring = new Set<string>();

  /** A rewrite's checkpoint moves, journaled before the transcript is written (`cloud-moved-`): `start` runs them once the
   * write is done, `cancel` drops them when it failed. A crash between the write and the moves leaves the journal, which the
   * next discovery runs again (`replayMoves`), in order. Gone once done. */
  let moveSeq = 0;
  function journalMoves(accountId: number, index: Index, id: string, moves: CheckpointMoves) {
    const file = path.join(deps.syncDir(accountId), `cloud-moved-${String(Date.now()).padStart(15, '0')}-${String(++moveSeq).padStart(6, '0')}-${sha256Hex(Buffer.from(`${index.identity}\0${id}`)).slice(0, 16)}.json`);
    deps.write(() => {
      mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      writeFileSync(file, JSON.stringify({version: 1, identity: index.identity, id, moved: [...moves.moved], present: [...moves.present], length: moves.length, dropped: [...moves.dropped], before: moves.before}), {flag: 'wx', mode: 0o600});
    });
    return {start: () => void runMoves(accountId, file, id, moves), cancel: () => deps.write(() => rmSync(file, {force: true}))};
  }
  /** Runs a journal's moves: its plan, decided on the first run, is kept in it before any checkpoint is renamed, so a run cut
   * short is carried on, never done twice. Answers whether it is done (its journal gone). */
  const runningMoves = new Map<string, Promise<boolean>>();
  const runMoves = (accountId: number, file: string, id: string, moves: CheckpointMoves) => runningMoves.get(file) ?? track(file, moveRun(accountId, file, id, moves));
  const moveRun = (accountId: number, file: string, id: string, moves: CheckpointMoves) => deps.store.moveCheckpoints(accountId, id, {...moves,
    onPlan: plan => deps.write(() => {
      const temporary = `${file}.tmp-${randomBytes(8).toString('hex')}`;
      writeFileSync(temporary, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')), plan}), {flag: 'wx', mode: 0o600});
      renameSync(temporary, file);
    })})
    .then(() => (deps.write(() => rmSync(file, {force: true})), true), error => (deps.log('[Aux cloud] A chat’s checkpoints follow their messages at the next pass', {accountId, sessionId: id, error: (error as Error).message}), false));
  /** One run of a journal at a time, from its first read to its removal: a replay meanwhile (a discovery, a Rewind) waits for
   * the one under way, and a journal another run already removed is done. */
  const track = (file: string, run: Promise<boolean>) => {
    const tracked = run.finally(() => runningMoves.delete(file));
    runningMoves.set(file, tracked);
    return tracked;
  };
  /** Runs the checkpoint moves a crash (or a failure) left, oldest first, all of them or `onlyId`'s: each only when the chat
   * holds the transcript it was for (its messages, up to its length, where it put them); one whose write never happened is
   * dropped. */
  async function replayMoves(accountId: number, index: Index, onlyId?: string): Promise<boolean> {
    let settled = true;
    const directory = deps.syncDir(accountId), only = onlyId && sha256Hex(Buffer.from(`${index.identity}\0${onlyId}`)).slice(0, 16);
    for (const name of (() => { try { return readdirSync(directory).filter(name => /^cloud-moved-[0-9]{15}-[0-9]{6}-[a-f0-9]{16}\.json$/.test(name) && (!only || name.endsWith(`-${only}.json`))).sort(); } catch { return []; } })()) {
      const file = path.join(directory, name);
      settled = await (runningMoves.get(file) ?? track(file, replayMove(accountId, index, file))) && settled;
    }
    return settled;
  }
  async function replayMove(accountId: number, index: Index, file: string) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    const saved = JSON.parse(text) as {identity?: string; id?: string; moved?: [string, string][]; present?: string[]; length?: number; dropped?: string[]; before?: number; plan?: [number, string | null][]};
    if (saved.identity !== index.identity || !ID.test(saved.id ?? '')) return true;
    const moves = {moved: new Map(saved.moved ?? []), present: new Set(saved.present ?? []), length: saved.length ?? 0, dropped: new Set(saved.dropped ?? []), before: saved.before ?? 0,
      ...saved.plan ? {plan: saved.plan} : {}};
    // A plan kept means its write happened and its run began: it is carried on whatever the chat holds now.
    const held = (await snapshotOf(accountId, saved.id!))?.rows.filter(row => Number(row.id) < moves.length).map(row => row.id) ?? [];
    if (moves.plan || (held.length === moves.present.size && held.every(rowId => moves.present.has(rowId)))) return moveRun(accountId, file, saved.id!, moves);
    deps.write(() => rmSync(file, {force: true}));
    return true;
  }
  /** Puts back any restore a crash interrupted: one that did not finish is undone; one that did is recorded in the index (a
   * journal from before 702, which has no entry, is forgotten). A recorded restore's journal is the index's, not undone.
   * `failed`: the restore of `onlyId` threw here, so it is undone whatever the chat now holds. A journal that can't be put
   * back yet (its chat is at work) throws for `onlyId`, whose work waits on it; for all of them it waits for the next. */
  async function recoverRestores(accountId: number, index: Index, onlyId?: string, failed = false) {
    const identity = index.identity;
    if (ownerOf(accountId) !== identity) return;
    for (const name of (() => { try { return readdirSync(deps.syncDir(accountId)); } catch { return []; } })()) {
      if (!/^cloud-restore-[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(deps.syncDir(accountId), name);
      if (restoring.has(file) && !failed) continue;
      try {
        await recoverRestore(accountId, index, file, onlyId, failed);
      } catch (error) {
        if (onlyId) throw error;
        deps.log('[Aux cloud] Interrupted chat restore waits', {accountId, error: (error as Error).message});
      }
    }
  }
  async function recoverRestore(accountId: number, index: Index, file: string, onlyId: string | undefined, failed: boolean) {
    const identity = index.identity, saved = JSON.parse(readFileSync(file, 'utf8')) as RestoreJournal;
    if (saved.identity !== identity || (onlyId && saved.id !== onlyId)) return;
    // Recorded, and the crash came before its own journal went (or, from an earlier 702 build, recorded in it).
    if (saved.done || index.done.has(doneJournal(file))) {
      if (!saved.done) deps.write(() => rmSync(file, {force: true}));
      return;
    }
    if (file !== restoreJournal(accountId, saved.id, identity)) throw Error('Invalid restoration checkpoint identity.');
    if (deps.store.busy(accountId, saved.id)) throw Error('Restoration recovery waits for inactive local work.');
    const now = await snapshotOf(accountId, saved.id, saved.entry?.desiredProjectId), state = deps.store.syncState(accountId, saved.id);
    const finished = !!now && (saved.targetBackup !== undefined ? contentOf(now) === saved.targetBackup
      : saved.targetContent !== undefined ? rawContentOf(now) === saved.targetContent : digestOf(now) === saved.targetDigest);
    if (!failed && now && finished) {
      if (saved.entry && state !== null) return recordRestore(index, file, saved, synced(saved.entry, now, state));
    } else if (saved.existed) {
      // The rows go back where they were. A restore that failed here moved no checkpoint; one a crash cut short may have:
      // its moves are run first if they were left, and the checkpoints then go back with their messages, each row by the
      // id its message has now.
      let moves = movesOf(saved.previousRows);
      if (!failed) {
        await replayMoves(accountId, index, saved.id);
        const here = new Map<string, string[]>();
        for (const row of now?.rows ?? []) {
          const key = msgKey(JSON.stringify(row.msg));
          const ids = here.get(key);
          if (ids) ids.push(row.id);
          else here.set(key, [row.id]);
        }
        const ambiguous = [...here.values()].filter(ids => ids.length > 1).flat();
        moves = movesOf(saved.previousRows.map((row, at) => {
          const ids = here.get(msgKey(JSON.stringify(row.msg)));
          return {id: ids?.length === 1 ? ids.shift()! : `new:${at}`, msg: row.msg};
        }), ambiguous);
      }
      const moving = journalMoves(accountId, index, saved.id, moves);
      deps.store.rewriteRows(accountId, saved.id, saved.previousRows);
      moving.start();
    }
    else if (deps.store.exists(accountId, saved.id)) deps.store.remove(accountId, saved.id);
    deps.write(() => rmSync(file, {force: true}));
  }

  /** A chat as read for a restore: its state then, and the Project it was read as held in. */
  type Read = {state: SyncState | null; snapshot: Snapshot | null; held: string | undefined};
  /** Restores a cloud snapshot as the local chat, unless it is busy or changed here since `expected`, and records `fields` as
   * its entry. Answers the entry, or nothing when nothing was restored. The snapshot's rows are the restore's: once written,
   * they are let go. `read`: the chat as the caller read it, taken as it is while the chat is unchanged since, rather than
   * read (and held) a second time. */
  async function restore(accountId: number, index: Index, snapshot: Snapshot, expected: string | undefined, fields: Entry, read?: Read): Promise<Entry | undefined> {
    const id = snapshot.session.id, identity = index.identity;
    if (ownerOf(accountId) !== identity || deps.store.busy(accountId, id)) return;
    try {
      await recoverRestores(accountId, index, id);
    } catch (error) {
      // An earlier restore of this chat to put back first, which waits for its work: this one waits with it.
      return void deps.log('[Aux cloud] Chat restore waits for an interrupted one', {accountId, sessionId: id, error: (error as Error).message});
    }
    // A rewrite's checkpoint moves a crash left for the chat are made first, against the transcript they were for.
    if (!await replayMoves(accountId, index, id)) return;
    const journal = restoreJournal(accountId, id, identity);
    const existing = deps.store.exists(accountId, id);
    let captured: {state: SyncState | null; snapshot: Snapshot | null} | undefined = !existing ? {state: null, snapshot: null}
      : read && read.state === deps.store.syncState(accountId, id) && read.held === index.sessions[id]?.desiredProjectId ? read : await syncedSnapshotOf(accountId, id, index);
    if (!captured || ownerOf(accountId) !== identity || deps.store.busy(accountId, id) ||
        deps.store.exists(accountId, id) !== existing || deps.store.syncState(accountId, id) !== captured.state) return;
    let current = captured.snapshot;
    // A chat here with no snapshot (incognito, ephemeral) matches nothing discovery saw.
    if ((existing ? current && contentOf(current) : undefined) !== expected) return;
    // From here to the store's write nothing waits: a Project this Mac doesn't have is held, and the chat is written in none
    // (the store's link to a Project must name one here).
    const project = snapshot.session.projectId, held = project !== null && !deps.store.hasProject(accountId, project) ? project : undefined;
    // Each row as the message it was here, where it is one (its id here then), so what names a message by its id follows it.
    // Byte-identical twins here can't be told apart: none of them is matched, and what names them goes.
    const here = new Map<string, string[]>();
    const previousDigest = createHash('sha256');
    for (const row of current?.rows ?? []) {
      const text = JSON.stringify(row.msg);
      previousDigest.update(text).update('\n');
      const key = msgKey(text);
      const ids = here.get(key);
      if (ids) ids.push(row.id);
      else here.set(key, [row.id]);
    }
    const ambiguous = [...here.values()].filter(ids => ids.length > 1).flat();
    // A Project deleted elsewhere stays marked so while a Mac that hasn't applied that deletion still names it.
    const was = index.sessions[id], gone = held && was?.desiredProjectGone && was.desiredProjectId === held;
    const recorded: Entry = {...fields, ...held ? {desiredProjectId: held, ...gone ? {desiredProjectGone: true as const} : {}} : {}};
    const saved: RestoreJournal = {version: 1, identity, id, existed: existing, previousRows: current?.rows ?? [], previousRowsDigest: previousDigest.digest('hex'),
      targetDigest: digestOf(snapshot), targetBackup: contentOf(snapshot), entry: recorded};
    // The snapshot's rows become the rows written, in place, and are let go once the store has them: the chat isn't held
    // twice while what was written is read back.
    const rows = snapshot.rows;
    for (const [at, row] of rows.entries()) {
      const ids = here.size ? here.get(msgKey(JSON.stringify(row.msg))) : undefined;
      rows[at] = {id: ids?.length === 1 ? ids.shift()! : `new:${at}`, msg: row.msg};
    }
    here.clear();
    const written: Snapshot = {...snapshot, session: {...snapshot.session, projectId: held ? null : project}};
    deps.write(() => mkdirSync(deps.syncDir(accountId), {recursive: true, mode: 0o700}));
    deps.write(() => writeRestoreJournal(journal, saved));
    // Drop the old chat's rows as soon as the journal is on disk so the previous and restored graphs never overlap in memory.
    saved.previousRows = [];
    if (read) read.snapshot = null;
    captured = undefined;
    current = null;
    restoring.add(journal);
    try {
      const stamp = stampOf(accountId, id);
      applying.add(stamp);
      let capture: Promise<{state: SyncState | null; snapshot: Snapshot | null} | undefined> | undefined;
      let directSynced: Entry | undefined;
      let moving: ReturnType<typeof journalMoves> | undefined;
      try {
        moving = existing ? journalMoves(accountId, index, id, movesOf(written.rows, ambiguous)) : undefined;
        deps.store.restore(accountId, written, {existing});
        const afterState = deps.store.snapshotMeta ? deps.store.syncState(accountId, id) : null;
        const afterMeta = afterState !== null ? deps.store.snapshotMeta!(accountId, id) : null;
        if (afterMeta && afterState !== null && afterState === deps.store.syncState(accountId, id)) {
          const postSnapshot: Snapshot = withHeldProject({version: 1, session: afterMeta.session, rows: written.rows, turns: afterMeta.turns}, held);
          const {backupDigest, contentDigest} = streamDigests(postSnapshot, {backup: true, raw: true, renumberRaw: true});
          const {localDigest: _legacy, ...base} = recorded;
          directSynced = {...base, backupDigest: backupDigest!, contentDigest: contentDigest!, localState: afterState};
        }
        rows.length = 0;
        moving?.start();
        if (!directSynced) capture = stableSnapshotOf(accountId, id, held);
      } catch (error) {
        moving?.cancel();
        await recoverRestores(accountId, index, id, true);
        throw new RecordRefused((error as Error).message);
      } finally {
        applying.delete(stamp);
      }
      const restored = capture ? await capture : undefined;
      const entry: Entry = {...directSynced ?? (restored?.snapshot && restored.state !== null ? synced(recorded, restored.snapshot, restored.state) : recorded),
        // The cloud holds this read time already, inside the snapshot.
        metaReadAt: snapshot.session.readAt};
      recordRestore(index, journal, saved, entry);
      return entry;
    } finally {
      restoring.delete(journal);
    }
  }

  async function listing(accountId: number, index: Index, since?: string): Promise<{records: CloudRecord[]; position: string | undefined} | null> {
    const records: CloudRecord[] = [];
    const valid = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= MAX_CURSOR_LENGTH ? value : undefined;
    let page: string | null = null, position: string | undefined, first = true;
    do {
      if (ownerOf(accountId) !== index.identity) return null;
      const query = since !== undefined ? `since=${encodeURIComponent(page ?? since)}` : page ? `cursor=${encodeURIComponent(page)}` : '';
      const reply: {items?: CloudRecord[]; nextCursor?: string | null; cursor?: unknown} = await json(accountId, 'GET', `/sync/sessions${query ? `?${query}` : ''}`);
      if (!Array.isArray(reply.items) || reply.items.length > 200) throw Error('Invalid session discovery page.');
      if (since !== undefined || first) position = valid(reply.cursor);
      // A Worker from before 702 ignores `since` and answers a full listing's first page, with no position: stop there.
      if (since !== undefined && position === undefined) return {records: [], position};
      first = false;
      records.push(...reply.items);
      page = reply.nextCursor ?? null;
      if (records.length > SESSION_ROWS_MAX) throw Error('Session discovery limit exceeded.');
    } while (page);
    return {records, position};
  }

  async function discover(accountId: number, retry = false) {
    const index = await indexOf(accountId);
    index.retrying = retry || !swept.has(index.identity);
    try {
      await listAndTake(accountId, index);
    } finally {
      index.retrying = false;
    }
  }
  async function listAndTake(accountId: number, index: Index) {
    await recoverRestores(accountId, index);
    await replayMoves(accountId, index);
    await relinkProjects(accountId, index);
    let listed: {records: CloudRecord[]; position: string | undefined} | null = null, since = false;
    if (index.cursor) {
      try {
        listed = await listing(accountId, index, index.cursor);
        if (!listed) return;
        since = listed.position !== undefined;
      } catch (error) {
        // A position the service no longer takes is dropped; any other failure is the discovery's, and the position stays.
        if (!(error instanceof ServiceError && error.status === 400 && (error.code === 'INVALID_CURSOR' || error.code === 'INVALID_INPUT'))) throw error;
        deps.log('[Aux cloud] The service refused the listing position; listing every chat', {accountId, code: error.code});
      }
      // A service that gives no position (or refused this one) is listed in full until it gives one again.
      if (!since) [index.cursor, index.dirty] = [undefined, index.dirty + 1];
    }
    if (!since) listed = await listing(accountId, index);
    if (!listed) return;
    const {records} = listed;
    const forget = (id: string) => {
      delete index.setAside[id];
      index.dirty++;
    };
    if (since) {
      const listedIds = new Set(records.map(record => record.id));
      for (const [id, aside] of Object.entries(index.setAside)) {
        if (listedIds.has(id) || !asideDue(index, aside)) continue;
        try {
          records.push(await json<CloudRecord>(accountId, 'GET', `/sync/sessions/${id}`));
        } catch (error) {
          if (missing(error)) forget(id);
        }
      }
    }
    if (since) deps.progress?.chatChanges?.(accountId, index, records);
    else deps.progress?.chatRecords(accountId, index, records);
    deps.progress?.chatCounts(accountId, index);
    index.current = listed.position !== undefined;
    // While the service is full: room again once a full listing holds fewer than it keeps: live chats under its limit on a
    // current service, every record on 701's, or for the bound on records (which no deletion frees) every record under it;
    // or, for the live limit, once a shorter listing holds a deletion. One refused chat then tries.
    const limit = limits.get(index.identity);
    if (limit) {
      const rows = limit === SESSION_ROWS_LIMIT, counted = index.current && !rows ? records.filter(record => !record.deletedAt).length : records.length;
      if (since ? !rows && records.some(record => record.deletedAt) : counted < (rows ? SESSION_ROWS_MAX : SESSION_RECORDS_MAX)) roomAgain(accountId, index);
    }
    const byCloud = cloudIds(index);
    if (!since) {
      const listedIds = new Set(records.map(record => record.id));
      for (const id of Object.keys(index.setAside)) if (!listedIds.has(id)) forget(id);
    }
    const canPrefetch = (record: CloudRecord) => {
      if (record.deletedAt || record.generation !== index.generation || !ID.test(record.id)) return false;
      if (typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0 || record.size > MAX_BLOB_BYTES
        || !/^[a-f0-9]{64}$/.test(record.sha256 ?? '') || !/^[a-f0-9-]{36}$/.test(record.blobId ?? '')) return false;
      const held = index.setAside[record.id];
      if (held && held.revision === record.revision && !asideDue(index, held)) return false;
      const localId = discoveredLocalId(index, record, byCloud), entry = index.sessions[localId];
      if (entry?.deleted || entry?.pendingDelete || (entry && entry.revision === record.revision) || deps.store.busy(accountId, localId)) return false;
      return !(entry?.localState !== undefined && deps.store.syncState(accountId, localId) !== entry.localState);
    };
    const prefetchItems: PrefetchItem<CloudRecord>[] = [];
    for (const [at, record] of records.entries()) {
      if (canPrefetch(record)) prefetchItems.push({key: at, bytes: record.size!, item: record});
    }
    const prefetch = createBlobPrefetcher(
      prefetchItems,
      (record, signal) => snapshotBlob(accountId, record.blobId, record.size, record.sha256, MAX_BLOB_BYTES, signal),
      {concurrency: PREFETCH_RECORD_CONCURRENCY, maxBytes: PREFETCH_MAX_BYTES, canContinue: () => ownerOf(accountId) === index.identity},
    );
    let settled = true;
    try {
      for (const [at, record] of records.entries()) {
        if (ownerOf(accountId) !== index.identity) return;
        let localId = discoveredLocalId(index, record, byCloud);
        const held = index.setAside[record.id];
        let aside = !!held && held.revision === record.revision && !asideDue(index, held);
        try {
          if (!aside) localId = await take(accountId, index, record, localId, byCloud, () => prefetch.take(at));
        } catch (error) {
          if (ownerOf(accountId) !== index.identity) {
            prefetch.abort();
            return;
          }
          // Only the record's own: a failure to reach the service ends the pass, which is tried again as before.
          if (!(error instanceof RecordRefused)) {
            prefetch.abort();
            throw error;
          }
          deps.log('[Aux cloud] Chat set aside: this Mac can’t restore it as it is', {accountId, sessionId: record.id, error: error.message});
          index.setAside[record.id] = {revision: record.revision, at: Date.now()};
          index.dirty++;
          aside = true;
        } finally {
          prefetch.drop(at);
          // The record's work may have restored it here, or moved this chat to a conflict copy.
          const local = index.sessions[localId], mapped = local?.cloudId === record.id ? local : undefined;
          if (local && !byCloud.has(local.cloudId)) byCloud.set(local.cloudId, localId);
          if (mapped && !record.deletedAt && record.generation === index.generation && !mapped.deleted && !mapped.pendingDelete && ownerOf(accountId) === index.identity) {
            await takeRead(accountId, localId, index, mapped, record).catch(error => deps.log('[Aux cloud] Read state from another Mac not taken', {accountId, sessionId: localId, error: (error as Error).message}));
          }
          const complete = chatRecordComplete(index, record, mapped);
          if (complete && index.setAside[record.id]) forget(record.id);
          else if (index.setAside[record.id]) aside = true;
          deps.progress?.chatCounts(accountId, index, record, mapped);
          if (!(aside || complete || (!record.deletedAt && record.generation !== index.generation))) settled = false;
        }
      }
    } finally {
      prefetch.abort();
    }
    for (const [id, entry] of Object.entries(index.sessions)) if (entry.pendingDelete) await flushDeletion(accountId, id, index).catch(() => {});
    deps.progress?.chatCounts(accountId, index);
    reportWaiting(accountId, index);
    if (ownerOf(accountId) !== index.identity) return;
    if (settled && listed.position !== undefined && listed.position !== index.cursor) [index.cursor, index.dirty] = [listed.position, index.dirty + 1];
    if (index.dirty) await save(index);
    // Each chat's own changes queue its backup. A chat changed while chat sync was off, or whose backup a quit cut short, has
    // none to come, so every chat is checked once: at the first discovery after the process starts or sync is switched on.
    if (!swept.has(index.identity)) {
      swept.add(index.identity);
      for (const id of deps.store.list(accountId)) if (!index.sessions[id]?.deleted) queueBackup(accountId, id);
    }
  }
  /** One listed record's work: its deletion sent or taken, a change here backed up, or its snapshot restored. Answers the local
   * chat that syncs as the record now. */
  /** The record's snapshot with its pictures put back (`withPictures`), the chat it was first published as, and the pictures
   * the service holds for it; nothing if the account changed meanwhile. The snapshot as opened isn't kept past this, so the
   * restore that takes the rows lets go of every one. */
  async function openedWithPictures(accountId: number, index: Index, record: CloudRecord, here: Row[] | undefined, legacy: Set<string>, prefetched?: () => Promise<Buffer | undefined>) {
    const opened = await open(accountId, record, prefetched), origin = opened.originSessionId || record.id;
    if (ownerOf(accountId) !== index.identity) return;
    return {origin, bound: boundPictures(opened), snapshot: await withPictures(accountId, opened, origin, here, legacy)};
  }
  async function take(accountId: number, index: Index, record: CloudRecord, localId: string, byCloud: Map<string, string>, prefetched?: () => Promise<Buffer | undefined>): Promise<string> {
    const entry = index.sessions[localId];
    if (entry?.pendingDelete) {
      await flushDeletion(accountId, localId, index).catch(() => {});
      return localId;
    }
    if (record.deletedAt) {
      // A deletion the cloud keeps as a tombstone needs no entry here: it can't come back (session-sync.md), and the
      // index stays the size of the live chats.
      if (entry?.deleted && entry.cloudId === record.id) {
        delete index.sessions[localId];
        index.dirty++;
        return localId;
      }
      if (!entry || entry.deleted) return localId;
      const captured = await syncedSnapshotOf(accountId, localId, index);
      if (ownerOf(accountId) !== index.identity || !captured || captured.state !== deps.store.syncState(accountId, localId)) return localId;
      const local = captured.snapshot;
      if (local && !unchanged(entry, local)) {
        // Changed here since: kept, and published again.
        entry.revision = null;
        await persist(accountId, localId, index);
      } else if (local && !deps.store.busy(accountId, localId)) {
        applying.add(stampOf(accountId, localId));
        try {
          deps.store.remove(accountId, localId);
        } finally {
          applying.delete(stampOf(accountId, localId));
        }
        entry.deleted = true;
        index.dirty++;
      }
      return localId;
    }
    if (entry?.deleted || record.generation !== index.generation || deps.store.busy(accountId, localId)) return localId;
    if (entry && entry.revision === record.revision) return localId;
    const held = index.sessions[localId]?.desiredProjectId;
    let captured = await syncedSnapshotOf(accountId, localId, index);
    if (ownerOf(accountId) !== index.identity || !captured) return localId;
    let local = captured.snapshot;
    if (local && !unchanged(entry, local)) {
      await persist(accountId, localId, index);
      // A change here that can't be backed up, against newer work in the cloud: that work is restored beside this chat, which
      // goes as a copy of its own once it can be sent, so neither waits on the other.
      const now = index.sessions[localId];
      if (!tooLarge.has(stampOf(accountId, localId)) || (now && now.cloudId !== record.id)) return localId;
      const {metaRevision: _slot, metaReadAt: _read, ...kept} = now ?? {cloudId: localId, revision: null};
      index.sessions[localId] = {...kept, cloudId: conflictId(localId), revision: null};
      index.dirty++;
      byCloud.delete(record.id);
      [localId, local] = [discoveredLocalId(index, record, byCloud), null];
    }
    if (ownerOf(accountId) !== index.identity) return localId;
    const legacy = new Set<string>(), taken = await openedWithPictures(accountId, index, record, local?.rows, legacy, prefetched);
    if (!taken) return localId;
    const {snapshot, origin, bound} = taken;
    if (localId !== record.id) snapshot.session.id = localId;
    snapshot.session.title = conflictTitle(snapshot.session.title, false);
    // Its parent as this Mac holds it: the local chat that syncs as the parent's record (published, it goes back).
    if (snapshot.session.parentId) snapshot.session.parentId = byCloud.get(snapshot.session.parentId) ?? snapshot.session.parentId;
    // LEGACY: a picture that came readable, or that this Mac had already and doesn't know sealed there, is owed sealed from
    // this Mac's copy now; the family's readable bookkeeping stays with it.
    const kept = entry && (entry.originSessionId || localId) === origin ? entry : undefined, mine = new Set(toolParts(local?.rows ?? []).filter(isPicture).map(part => sha256Hex(pictureBytes(part))));
    for (const sha of bound) if (mine.has(sha) && !kept?.pictures?.includes(sha)) legacy.add(sha);
    const unsealed = [...new Set([...kept?.unsealed ?? [], ...legacy])].sort();
    const expected = local ? contentOf(local) : undefined;
    const read: Read | undefined = local ? {...captured, held} : undefined;
    // Release local references before `restore` writes its journal and clears `read.snapshot`.
    captured = undefined;
    local = null;
    const restored = await restore(accountId, index, snapshot, expected, {cloudId: record.id, revision: record.revision,
      originSessionId: origin, pictures: bound.filter(sha => !legacy.has(sha)), ...legacy.size ? {picturesOwed: true as const} : {},
      ...carried({...kept?.readable ? {readable: kept.readable} : {}, unsealed}), ...toolParts(snapshot.rows).some(isPictureRef) ? {picturesMissing: true} : {}},
      read);
    if (restored) await saveSoon(index);
    return localId;
  }

  /** Links each chat whose Project is held to it once this Mac has it, and lets go of a hold the chat no longer needs. */
  async function relinkProjects(accountId: number, index: Index) {
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (!entry.desiredProjectId) continue;
      const stamp = stampOf(accountId, id);
      applying.add(stamp);
      try {
        if (!deps.store.linkProject(accountId, id, entry.desiredProjectId)) continue;
      } finally {
        applying.delete(stamp);
      }
      delete entry.desiredProjectId;
      delete entry.desiredProjectGone;
      index.dirty++;
    }
    if (index.dirty) await save(index);
  }

  /** A chat changed: backed up 5 s after its last change; while it is at work, when it stops or once it has waited
   * BUSY_BACKUP_EVERY_MS, so a long run neither uploads its growing transcript at every pause nor goes unsaved. */
  function queueBackup(accountId: number, id: string) {
    const identity = ownerOf(accountId);
    if (!identity || applying.has(stampOf(accountId, id))) return;
    arm(accountId, id, identity, BACKUP_DELAY_MS);
  }
  function arm(accountId: number, id: string, identity: string, ms: number) {
    const stamp = stampOf(accountId, id);
    clearTimeout(timers.get(stamp));
    const timer = setTimeout(() => {
      timers.delete(stamp);
      if (ownerOf(accountId) !== identity) return void holding.delete(stamp);
      if (deps.store.busy(accountId, id)) {
        const due = holding.get(stamp) ?? Date.now() + BUSY_BACKUP_EVERY_MS;
        holding.set(stamp, due);
        if (Date.now() < due) return arm(accountId, id, identity, due - Date.now());
      }
      const pending = (error: unknown) => {
        // Said once per chat until it is sent.
        if (!unsent.has(stamp)) deps.log('[Aux cloud] Session backup pending; local history preserved', {accountId, sessionId: id, error: (error as Error)?.message});
        unsent.set(stamp, {accountId, id});
      };
      indexOf(accountId).then(index => enqueue(index, () => persist(accountId, id, index)).then(outcome => {
        unsent.delete(stamp);
        // A capture the chat changed under is taken again shortly, still due when it was.
        if (outcome !== false) holding.delete(stamp);
      }, pending)).catch(pending);
    }, ms);
    timer.unref?.();
    timers.set(stamp, timer);
  }

  /** A chat was deleted here: if it was ever backed up, its deletion is journaled (it survives a restart) and sent, or, while
   * sync or Chats is off or the account paused, sent once chat sync works for that owner again. One chat sync never published
   * (incognito, ephemeral, or deleted within its first 5 s) sends nothing, so its id never reaches the cloud. */
  function queueDelete(accountId: number, id: string) {
    const owner = deps.owner(accountId) ?? deps.pausedOwner?.(accountId) ?? null, stamp = stampOf(accountId, id);
    if (!owner || applying.has(stamp)) return;
    const {identity} = owner;
    clearTimeout(timers.get(stamp));
    timers.delete(stamp);
    holding.delete(stamp);
    if (refused.delete(stamp)) void indexOf(accountId, owner).then(index => reportLimit(accountId, index), () => {});
    if (tooLarge.delete(stamp)) void indexOf(accountId, owner).then(index => reportWaiting(accountId, index), () => {});
    void indexOf(accountId, owner).then(index => enqueue(index, async () => {
      if ((ownerOf(accountId) ?? deps.pausedOwner?.(accountId)?.identity) !== identity || index.identity !== identity) return;
      const known = index.sessions[id];
      // A copy of its own that never got published leaves no family on the service: its pictures go.
      const family = known?.pendingCopy?.family ? known.pendingCopy : undefined;
      // Sealed at tokens only this Mac's key gives (without it, kept to remove once it is back); LEGACY: a readable one at
      // `attachments/picture-<sha256>`, which needs no key.
      const sealed = family?.pictures ?? [], readable = [...new Set([...sealed, ...family?.unsealed ?? []])], route = `/attachment-sessions/${encodeURIComponent(family?.id ?? '')}/files`;
      const key = sealed.length ? await sealingKey(accountId) : null, unused = (error: unknown) => void deps.log('[Aux cloud] An unused chat picture stays on the service', {accountId, error: (error as Error).message});
      try {
        for (const sha256 of key ? sealed : []) await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(tokenPath(key!, contextOf(owner, family!.id, 'picture', sha256)))}`).catch(unused);
        for (const sha256 of readable) await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(picturePath(sha256))}`).catch(unused);
      } finally {
        key?.fill(0);
      }
      if (sealed.length && !key) {
        index.orphans = [...index.orphans ?? [], {family: family!.id, pictures: sealed}];
        await save(index);
      }
      if (!known || known.deleted || (known.revision === null && !known.pendingDelete)) return;
      deps.write(() => {
        mkdirSync(deps.syncDir(accountId), {recursive: true, mode: 0o700});
        try {
          writeFileSync(deleteJournal(accountId, id, identity), JSON.stringify({version: 1, identity, sessionId: id}), {mode: 0o600, flag: 'wx'});
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      });
      index.sessions[id] = {...known, pendingDelete: true};
      await save(index);
      // While chat sync is off for the owner, the next discovery for it sends the deletion.
      if (ownerOf(accountId) === identity) return flushDeletion(accountId, id, index);
    })).catch(() => deps.log('[Aux cloud] Session deletion pending', {accountId, sessionId: id}));
  }

  /** A chat's attachment transfers: the gate (Chats syncing, not incognito or ephemeral) and its identity, checked after
   * each step. Null when nothing is to be done. */
  function attachmentGate(accountId: number, chat: AttachedChat) {
    const owner = ownerOf(accountId);
    if (!owner || chat.incognito || chat.ephemeral) return null;
    const transfer = deps.transfer?.(accountId) ?? null;
    return () => {
      if (ownerOf(accountId) !== owner || (deps.transfer?.(accountId) ?? null) !== transfer) throw Error(ATTACHMENT_TEXT.changed);
    };
  }
  /** The chat's id on the service: where it was first published from, for a chat another Mac made. */
  async function bindingOf(accountId: number, id: string) {
    const origin = (await indexOf(accountId)).sessions[id]?.originSessionId;
    return typeof origin === 'string' && ID.test(origin) ? origin : id;
  }
  /** A file the chat's attachments on the service hold (`namespace`'s), checked against what the service says of it; null when
   * it holds none there. `check` runs before the bytes are fetched. */
  async function boundFile(accountId: number, namespace: string, localPath: string, check: () => void = () => {}) {
    let record: {localPath?: unknown; id?: unknown; attachmentId?: unknown; size?: unknown; sha256?: unknown; mimeType?: unknown; name?: unknown};
    try {
      record = await json(accountId, 'GET', `/attachment-sessions/${encodeURIComponent(namespace)}/files?path=${encodeURIComponent(localPath)}`);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    if (record.localPath !== localPath || typeof record.id !== 'string' || !/^[a-f0-9-]{36}$/.test(record.id) || typeof record.attachmentId !== 'string'
      || !Number.isSafeInteger(record.size) || (record.size as number) < 0 || (record.size as number) > MAX_SEALED_BYTES || typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) {
      throw Error(ATTACHMENT_TEXT.metadata);
    }
    check();
    const response = await deps.request(accountId, 'GET', `/attachments/${record.id}/content`, {transfer: true});
    if (!response.ok) throw new ServiceError(response.status, 'Failed to recover private attachment');
    // Into one buffer of the size the service declared, which is never passed.
    const reader = response.body?.getReader(), bytes = Buffer.allocUnsafe(record.size as number);
    if (!reader) throw Error(ATTACHMENT_TEXT.noBody);
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (size + next.value.byteLength > bytes.length) {
          await reader.cancel();
          throw Error(ATTACHMENT_TEXT.overSize);
        }
        bytes.set(next.value, size);
        size += next.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (size !== record.size || sha256Hex(bytes) !== record.sha256) throw Error(ATTACHMENT_TEXT.integrity);
    return {record: record as {id: string; attachmentId: string; sha256: string; mimeType?: unknown; name?: unknown}, bytes};
  }
  const restores = new Map<string, Promise<string | null>>();
  const backups = new Map<string, Promise<number | void>>();
  const forgetting = new Set<string>();
  /** LEGACY: the upgrade journals waiting, per owner, as the last retry and the look made them: the look holds at 20. */
  const upgrades = new Map<string, Set<string>>();
  const upgrading = (identity: string) => upgrades.get(identity)?.size ?? 0;
  const noteUpgrade = (identity: string, journal: string) => (upgrades.get(identity) ?? upgrades.set(identity, new Set()).get(identity)!).add(journal);
  const attachmentJournal = (accountId: number, owner: string, chatId: string, file: string) =>
    path.join(deps.syncDir(accountId), `cloud-attachment-${sha256Hex(JSON.stringify([owner, chatId, file]))}.json`);
  const clearAttachment = (journal: string) => {
    for (const held of upgrades.values()) held.delete(journal);
    deps.write(() => rmSync(journal, {force: true}));
  };

  function saveAttachment(journal: string, pending: PendingAttachment) {
    deps.write(() => {
      mkdirSync(path.dirname(journal), {recursive: true, mode: 0o700});
      const temporary = `${journal}.tmp-${randomBytes(8).toString('hex')}`;
      writeFileSync(temporary, JSON.stringify(pending), {mode: 0o600, flag: 'wx'});
      renameSync(temporary, journal);
    });
  }
  const backedOff = (pending: PendingAttachment): PendingAttachment => {
    const delay = Math.min(Math.max((pending.delay ?? 0) * 2, ATTACHMENT_RETRY_MS[0]), ATTACHMENT_RETRY_MS[1]);
    return {...pending, retryAt: Date.now() + delay, delay};
  };

  /** Sends a journaled backup (or removal); answers the bytes read. A failure keeps the journal, tried again a minute later,
   * doubling to six hours, and is thrown to the caller; a file gone here, or too large, clears it. */
  function sendAttachment(accountId: number, journal: string, pending: PendingAttachment, check: () => void, read?: (file: string) => Promise<Buffer>) {
    const active = backups.get(journal);
    if (active || forgetting.has(journal)) return active ?? Promise.resolve();
    let current: PendingAttachment | undefined = pending;
    const keep = (next: PendingAttachment) => saveAttachment(journal, current = next), clear = () => (clearAttachment(journal), current = undefined);
    const work = (async (): Promise<number | void> => {
      check();
      const index = await indexOf(accountId);
      check();
      if (!deps.store.exists(accountId, pending.chatId)) return void clear();
      // Until there's a committed snapshot, the cloud has no chat lifecycle to own this binding.
      const entry = index.sessions[pending.chatId];
      if (!pending.forget && (entry?.revision == null || entry.pendingDelete || entry.deleted)) return;
      // Nothing is read or sent without the key: the journal waits for it.
      const key = await sealingKey(accountId), owner = deps.owner(accountId);
      if (!key || !owner) {
        key?.fill(0);
        return;
      }
      try {
        const family = await bindingOf(accountId, pending.chatId), route = `/attachment-sessions/${encodeURIComponent(family)}/files`;
        const context = contextOf(owner, family, 'file', pending.localPath), at = tokenPath(key, context);
        check();
        if (pending.forget) {
          await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(at)}`);
          check();
          return void clear();
        }
        let bytes: Buffer;
        try {
          bytes = await (read ? read(pending.localPath) : deps.readAttachment!(accountId, pending.chatId, pending.localPath));
        } catch (error) {
          // The person deleted the local upload while sync was paused or offline.
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return void clear();
          if (code === 'EFBIG') clear();
          throw error;
        }
        check();
        if (bytes.length > MAX_BLOB_BYTES) {
          clear();
          throw Error(ATTACHMENT_TEXT.tooLarge);
        }
        const {uploaded, ...rest} = pending, sha256 = sha256Hex(bytes);
        let blob = uploaded?.sealed && uploaded.sha256 === sha256 && uploaded.family === family ? uploaded : undefined;
        // An upload it no longer uses (LEGACY: a readable one; a sealed one for another family or an earlier copy of the
        // file) is retired once the new one is bound, never before.
        const source = !blob && uploaded && /^[a-f0-9-]{36}$/.test(uploaded.id) ? {...rest, retire: [...new Set([...rest.retire ?? [], uploaded.id])]} : rest;
        if (!blob) {
          const sealed = sealAttachment(key, context, {id: pending.attachmentId, name: pending.name, type: pending.type}, bytes);
          blob = {id: (await upload(accountId, sealed, 'attachment')).id, sha256, sealed: true, family};
          check();
          keep({...source, uploaded: blob});
        }
        try {
          await json(accountId, 'PUT', route, {localPath: at, attachmentId: at.slice(12), blobId: blob.id});
        } catch (error) {
          const code = error instanceof ServiceError ? error.code : undefined;
          if (code === 'SESSION_BACKUP_DELETED') {
            check();
            if (!deps.store.exists(accountId, pending.chatId)) return void clear();
            // Local edits may still publish a conflict copy. Keep the file queued without its retired blob.
            keep(source);
          } else if (missing(error) || code === 'UPLOAD_INCOMPLETE') {
            check();
            keep(source);
          }
          throw error;
        }
        check();
        // Retired only if nothing binds it (another family's copy may), by the service's own retirement.
        for (const id of source.retire ?? []) await json(accountId, 'DELETE', `/attachments/${id}?unbound=1`).catch(error => {
          if (!missing(error)) throw error;
        });
        // LEGACY: its readable twin, seen there, waits until every Mac seals (`retireReadable`).
        if (pending.upgrade && await json(accountId, 'GET', `${route}?path=${encodeURIComponent(pending.localPath)}`).catch(error => {
          if (missing(error)) return undefined;
          throw error;
        })) {
          const now = index.sessions[pending.chatId];
          if (now && (now.originSessionId && ID.test(now.originSessionId) ? now.originSessionId : pending.chatId) === family && !now.readable?.includes(pending.localPath)) {
            now.readable = [...now.readable ?? [], pending.localPath].sort();
            index.dirty++;
            await save(index);
          }
        }
        check();
        clear();
        return bytes.length;
      } finally {
        key.fill(0);
      }
    })().catch(error => {
      // Waits: its next try is a minute on, doubling (an account change leaves it for that account).
      if (current && (error as Error).message !== ATTACHMENT_TEXT.changed) keep(backedOff(current));
      throw error;
    }).finally(() => backups.delete(journal));
    backups.set(journal, work);
    return work;
  }

  /** Each file the person attached to the chat (its messages' `attachments`), backed up again from this Mac's copy into the
   * chat's attachments as they are now (its family's). One whose copy is gone here can't be. A failure waits in its journal,
   * as any attachment backup's does. */
  async function rebindAttachments(accountId: number, chatId: string, snapshot: Snapshot) {
    for (const attachment of attachedFiles(snapshot)) {
      await backupAttachment(accountId, {id: chatId}, attachment).catch(error => deps.log('[Aux cloud] Attachment backup pending', {accountId, sessionId: chatId, error: (error as Error).message}));
    }
  }
  function retryChatAttachments(accountId: number, chatId: string, owner: string) {
    void retryAttachments(accountId, chatId, owner).catch(error =>
      deps.log('[Aux cloud] Attachment retry deferred', {accountId, error: (error as Error).message}));
  }

  /** The journals due, outside the account's queue: each waiting one once its time comes; LEGACY upgrades at their own pace,
   * at most 20 files and 256 MiB a poll. */
  async function retryAttachments(accountId: number, chatId?: string, owner = ownerOf(accountId)) {
    if (!owner || !deps.readAttachment || ownerOf(accountId) !== owner) return;
    const directory = deps.syncDir(accountId);
    let files: string[];
    try {
      files = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const pace = {files: 0, bytes: 0}, seen = new Set<string>();
    for (const file of files) {
      if (ownerOf(accountId) !== owner) return;
      if (!/^cloud-attachment-[a-f0-9]{64}\.json$/.test(file)) continue;
      const journal = path.join(directory, file);
      try {
        const stat = lstatSync(journal, {throwIfNoEntry: false});
        if (!stat?.isFile() || stat.size > 16_384) continue;
        const pending = JSON.parse(readFileSync(journal, 'utf8')) as PendingAttachment;
        if (pending?.version !== 1 || pending.owner !== owner || pending.transfer !== (deps.transfer?.(accountId) ?? null)
          || (chatId !== undefined && pending.chatId !== chatId) || !ID.test(pending.chatId) || !storedAttachmentPath(pending.localPath)
          || journal !== attachmentJournal(accountId, owner, pending.chatId, pending.localPath)) continue;
        if (!deps.store.exists(accountId, pending.chatId)) {
          clearAttachment(journal);
          continue;
        }
        if (pending.upgrade) seen.add(journal);
        if ((pending.retryAt ?? 0) > Date.now()) continue;
        if (pending.upgrade && (pace.files >= UPGRADE_FILES_PER_POLL || pace.bytes >= UPGRADE_BYTES_PER_POLL || !spend(accountId, 'upgrade'))) continue;
        const check = attachmentGate(accountId, {id: pending.chatId});
        const sent = check ? await sendAttachment(accountId, journal, pending, check) : undefined;
        if (pending.upgrade) [pace.files, pace.bytes] = [pace.files + 1, pace.bytes + (sent ?? 0)];
      } catch (error) {
        deps.log('[Aux cloud] Attachment backup pending', {accountId, error: (error as Error).message});
      }
    }
    if (chatId === undefined) upgrades.set(owner, new Set([...seen].filter(journal => lstatSync(journal, {throwIfNoEntry: false}))));
  }

  /** Journals the file's backup (LEGACY `upgrade`: one a build before sealing bound readable, which keeps a waiting journal
   * as it is). Null when one is already under way, or there is nothing to do. */
  function journalAttachment(accountId: number, chat: AttachedChat, attachment: Attachment, upgrade = false) {
    const check = attachmentGate(accountId, chat), localPath = storedAttachmentPath(attachment.path), owner = ownerOf(accountId);
    if (!check || !localPath || !owner || typeof attachment.id !== 'string') return null;
    const journal = attachmentJournal(accountId, owner, chat.id, localPath);
    if (backups.has(journal) || forgetting.has(journal) || (upgrade && lstatSync(journal, {throwIfNoEntry: false}))) return null;
    // Its own type, sealed with it: the service sees only the sealed type.
    const type = typeof attachment.mimeType === 'string' && attachment.mimeType && attachment.mimeType.length <= 255 ? attachment.mimeType : 'application/octet-stream';
    const pending: PendingAttachment = {version: 1, owner, transfer: deps.transfer?.(accountId) ?? null, chatId: chat.id, localPath,
      attachmentId: attachment.id, name: attachment.name, type, ...upgrade ? {upgrade: true} : {}};
    saveAttachment(journal, pending);
    if (upgrade) noteUpgrade(owner, journal);
    return {journal, pending, check};
  }
  /** Journal the completed upload before trying the service. A failed transfer is retried from its local file. */
  async function backupAttachment(accountId: number, chat: AttachedChat, attachment: Attachment, read?: (localPath: string) => Promise<Buffer>, upgrade = false) {
    const localPath = storedAttachmentPath(attachment.path), owner = ownerOf(accountId);
    if (!read && !deps.readAttachment) return;
    const active = localPath && owner ? backups.get(attachmentJournal(accountId, owner, chat.id, localPath)) : undefined;
    if (active) return active.then(() => {});
    const made = journalAttachment(accountId, chat, attachment, upgrade);
    if (made) await sendAttachment(accountId, made.journal, made.pending, made.check, read);
  }

  return {
    queueBackup, queueDelete,
    async persist(accountId: number, id: string) {
      if (!ownerOf(accountId)) return;
      const index = await indexOf(accountId);
      return enqueue(index, () => persist(accountId, id, index));
    },
    /** The account's chats whose backup failed, queued again (the agent sync's minute poll). */
    async retryUnsent(accountId: number) {
      for (const {accountId: owner, id} of [...unsent.values()]) if (owner === accountId) queueBackup(accountId, id);
      const identity = ownerOf(accountId);
      const waiting = [...tooLarge.values()].filter(chat => chat.accountId === accountId && chat.identity === identity && chat.reason === 'size');
      await Promise.all([
        identity && waiting.length && supportsSnapshotParts(accountId, identity).then(available => {
          if (available && ownerOf(accountId) === identity) for (const chat of waiting) queueBackup(accountId, chat.id);
        }).catch(error => deps.log('[Aux cloud] Chat backup formats will be checked again next poll', {accountId, error: (error as Error).message})),
        retryAttachments(accountId).catch(error => deps.log('[Aux cloud] Attachment retry deferred', {accountId, error: (error as Error).message})),
        ownerOf(accountId) && indexOf(accountId).then(index => enqueue(index, () => retryPictures(accountId, index)))
          .catch(error => deps.log('[Aux cloud] Chat pictures wait for the next poll', {accountId, error: (error as Error).message})),
      ]);
    },
    backupAttachment,
    /** The phone's file transfer acknowledges the local file without waiting for its cloud upload. */
    queueAttachment(accountId: number, chat: AttachedChat, attachment: Attachment) {
      void backupAttachment(accountId, chat, attachment).catch(error => deps.log('[Aux cloud] Attachment backup pending',
        {accountId, sessionId: chat.id, error: (error as Error).message}));
    },
    /** A missing `attachments/<name>`, brought back from the service and written by `write` (the chat's own attachment writer);
     * its path, or null when the service has none. Sealed, it is opened with its own id, name and type; LEGACY: readable, as a
     * build before sealing bound it, it is then sealed from the copy now here. Two reads of one path share one restore. */
    restoreAttachment(accountId: number, chat: AttachedChat, requested: string, write: (file: {id: string; name: string; mimeType: string; data: string}) => Promise<string>) {
      const check = attachmentGate(accountId, chat), localPath = storedAttachmentPath(requested);
      if (!check || !localPath) return Promise.resolve(null);
      const stamp = JSON.stringify([accountId, ownerOf(accountId), chat.id, localPath]);
      let running = restores.get(stamp);
      if (!running) restores.set(stamp, running = (async () => {
        const family = await bindingOf(accountId, chat.id), key = await sealingKey(accountId), text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
        let found: {id: string; name: string; type: string | undefined; bytes: Buffer; legacy?: true} | undefined;
        try {
          const sealed = key && await sealedFile(accountId, key, contextOf(deps.owner(accountId)!, family, 'file', localPath), check);
          if (sealed) found = {id: text(sealed.header.id) ?? sealed.record.attachmentId, name: text(sealed.header.name) ?? localPath.slice(12), type: text(sealed.header.type), bytes: sealed.bytes};
        } finally {
          key?.fill(0);
        }
        const file = found ? undefined : await boundFile(accountId, family, localPath, check);
        if (file && file.record.mimeType !== SEALED_TYPE) found = {id: file.record.attachmentId, name: text(file.record.name) ?? localPath.slice(12), type: text(file.record.mimeType), bytes: file.bytes, legacy: true};
        if (!found) return null;
        check();
        const mimeType = found.type ?? 'application/octet-stream';
        const restored = await write({id: found.id, name: localPath.slice(12), mimeType, data: found.bytes.toString('base64')});
        check();
        if (found.legacy) void backupAttachment(accountId, chat, {id: found.id, name: found.name, mimeType, path: restored}, undefined, true)
          .catch(error => deps.log('[Aux cloud] Attachment backup pending', {accountId, sessionId: chat.id, error: (error as Error).message}));
        return restored;
      })().finally(() => restores.delete(stamp)));
      return running;
    },
    /** The person deleted an attachment: the chat's record for that one path removed on the service, before the file goes. Its
     * sealed binding needs the key: without it the removal waits in the file's journal and goes once the key is back. */
    async forgetAttachment(accountId: number, chat: AttachedChat, requested: string) {
      const check = attachmentGate(accountId, chat), localPath = storedAttachmentPath(requested), owner = ownerOf(accountId);
      if (!check || !localPath || !owner) return;
      const journal = attachmentJournal(accountId, owner, chat.id, localPath);
      forgetting.add(journal);
      try {
        await backups.get(journal)?.catch(() => {});
        check();
        const family = await bindingOf(accountId, chat.id), route = `/attachment-sessions/${encodeURIComponent(family)}/files`, key = await sealingKey(accountId);
        try {
          check();
          if (key) await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(tokenPath(key, contextOf(deps.owner(accountId)!, family, 'file', localPath)))}`);
          // LEGACY: the readable binding a build before sealing made.
          await json(accountId, 'DELETE', `${route}?path=${encodeURIComponent(localPath)}`);
          check();
          if (key) clearAttachment(journal);
          else saveAttachment(journal, {version: 1, owner, transfer: deps.transfer?.(accountId) ?? null, chatId: chat.id, localPath, attachmentId: '', name: '', type: '', forget: true});
          // Both gone by the person's own hand: nothing of it is left to retire or to take for another Mac's delete.
          const entry = (await indexOf(accountId)).sessions[chat.id];
          if (entry?.readable?.includes(localPath)) {
            entry.readable = entry.readable.filter(at => at !== localPath);
            await save(await indexOf(accountId));
          }
        } finally {
          key?.fill(0);
        }
      } finally {
        forgetting.delete(journal);
      }
    },
    /** Chat sync was switched on for the account (or its owner changed): its next discovery checks every chat for a backup. */
    sweepNext(accountId: number) {
      const identity = ownerOf(accountId);
      if (identity) swept.delete(identity);
    },
    async discover(accountId: number, retry = false) {
      const index = await indexOf(accountId);
      return enqueue(index, () => discover(accountId, retry));
    },
    /** Runs, first, any checkpoint move a crash left for the chat (Rewind asks before it reads its checkpoints). */
    /** Runs `id`'s left checkpoint moves; answers whether none is left. */
    async settleMoves(accountId: number, id: string) {
      return !ownerOf(accountId) || replayMoves(accountId, await indexOf(accountId), id);
    },
    /** Projects arrived from the service: the chats held for them are linked. */
    async relinkProjects(accountId: number) {
      if (!ownerOf(accountId)) return;
      const index = await indexOf(accountId);
      await relinkProjects(accountId, index);
    },
    /** A Project deleted elsewhere is about to go here: its synced chats keep syncing as in it, so the deletion here is no
     * change of theirs to send against the version the deleting Mac sends of each. */
    async holdProject(accountId: number, projectId: string) {
      const owner = deps.owner(accountId) ?? deps.pausedOwner?.(accountId);
      if (!owner) return;
      const index = await indexOf(accountId, owner);
      for (const id of deps.store.projectChats(accountId, projectId)) {
        const entry = index.sessions[id];
        if (!entry || entry.revision === null || entry.deleted || entry.pendingDelete) continue;
        Object.assign(entry, {desiredProjectId: projectId, desiredProjectGone: true});
        index.dirty++;
      }
      if (index.dirty) await save(index);
    },
    /** Discovery when the chats are listed, at most once in 30 s per owner; `pass` is the discovery to run (the tracked one). */
    startDiscovery(accountId: number, pass?: () => Promise<unknown>) {
      const identity = ownerOf(accountId);
      if (!identity) return;
      const previous = discovery.get(identity);
      if (previous && (previous.running || Date.now() - previous.at < DISCOVERY_EVERY_MS)) return;
      const state = {at: Date.now(), running: true};
      discovery.set(identity, state);
      void (pass ? pass() : indexOf(accountId).then(index => enqueue(index, () => discover(accountId))))
        .catch(() => deps.log('[Aux cloud] Session discovery deferred; local history preserved', {accountId})).finally(() => (state.running = false));
    },
    /** Whether a store change is chat sync's own (a restore), which must not queue a backup. */
    applying: (accountId: number, id: string) => applying.has(stampOf(accountId, id)),
  };
}
export type ChatSync = ReturnType<typeof createChatSync>;
