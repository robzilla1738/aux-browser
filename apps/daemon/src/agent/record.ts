import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {WriteBoundary} from '../boundary.ts';

export const RECORD_VERSION = 3;
const COOKIE_CHOICES = ['reject', 'accept', 'ask'] as const, REPLY_STYLES = ['balanced', 'concise', 'detailed'] as const;
type CookieBanners = typeof COOKIE_CHOICES[number];
type ReplyStyle = typeof REPLY_STYLES[number];
export interface AgentRecord {
  version: number;
  avatarRevision: string;
  setupCompleted: boolean;
  cookieBanners: CookieBanners;
  replyStyle: ReplyStyle;
  revision: number;
  homeSessionId: string | null;
  promptStamps: Record<string, {stamp: string; at: number}>;
}
const SHARED_FIELDS = ['avatarRevision', 'setupCompleted', 'cookieBanners', 'replyStyle', 'revision'] as const;
const MAX_AVATAR_BYTES = 768 * 1024, MAX_AVATAR_SIDE = 1024, PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), DATA_PREFIX = 'data:image/png;base64,';

/** A record as version 3 reads it (1, "Normalising"). */
export function normaliseRecord(raw: unknown): AgentRecord {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    version: RECORD_VERSION,
    avatarRevision: typeof value.avatarRevision === 'string' && /^[0-9a-f]{16}$/.test(value.avatarRevision) ? value.avatarRevision : '',
    setupCompleted: value.setupCompleted === true,
    cookieBanners: COOKIE_CHOICES.includes(value.cookieBanners as CookieBanners) ? value.cookieBanners as CookieBanners : 'reject',
    replyStyle: REPLY_STYLES.includes(value.replyStyle as ReplyStyle) ? value.replyStyle as ReplyStyle : 'balanced',
    revision: Number.isSafeInteger(value.revision) ? value.revision as number : 0,
    homeSessionId: typeof value.homeSessionId === 'string' && value.homeSessionId ? value.homeSessionId : null,
    promptStamps: value.promptStamps && typeof value.promptStamps === 'object' && !Array.isArray(value.promptStamps) ? value.promptStamps as AgentRecord['promptStamps'] : {},
  };
}

/** A PNG's checks (1.1, `agentSetAvatar`): the bytes, or the refusal's words. */
export function checkAvatar(dataUrl: string): Buffer {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(DATA_PREFIX)) throw new Error('The avatar must be a PNG image.');
  const bytes = Buffer.from(dataUrl.slice(DATA_PREFIX.length), 'base64');
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG) || bytes.toString('latin1', 12, 16) !== 'IHDR') throw new Error('The avatar must be a PNG image.');
  if (bytes.length > MAX_AVATAR_BYTES) throw new Error('The avatar image is too large.');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > MAX_AVATAR_SIDE || height > MAX_AVATAR_SIDE) throw new Error('The avatar image size is not supported.');
  return bytes;
}

/**
 * The record's store. `accountFolder(a)` is `control/u/<a>`; `sharedFolder` is `control/agent-shared/agent`.
 */
export function agentRecords({accountFolder, sharedFolder, boundary}: {accountFolder(accountId: number): string; sharedFolder(): string; boundary: Pick<WriteBoundary, 'sync' | 'assertOwner'>}) {
  const accountFile = (accountId: number) => path.join(accountFolder(accountId), 'agent', 'agent.json');
  const sharedFile = () => path.join(sharedFolder(), 'agent.json'), avatarFile = () => path.join(sharedFolder(), 'avatar.png');
  const readJson = (file: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : {};
    }
  };
  /** Ownership first, then each file through a temporary file and a rename, inside the boundary (0700 folders, 0600 files). */
  const write = (files: readonly [string, string | Buffer][]) => {
    boundary.assertOwner();
    boundary.sync(() => {
      for (const [file, content] of files) {
        mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, content, {mode: 0o600});
        renameSync(temporary, file);
      }
    });
  };
  const save = (accountId: number, record: AgentRecord) => {
    const shared = {version: RECORD_VERSION, ...Object.fromEntries(SHARED_FIELDS.map(field => [field, record[field]]))};
    write([[sharedFile(), `${JSON.stringify(shared, null, 2)}\n`], [accountFile(accountId), `${JSON.stringify(record, null, 2)}\n`]]);
  };
  const read = (accountId: number): AgentRecord => {
    const own = readJson(accountFile(accountId));
    let shared = readJson(sharedFile());
    // Migration: no shared file yet, but this account has one: its shared fields, and its old avatar, go to the shared root.
    // A revision whose picture isn't there is not carried over.
    if (shared === undefined && own) {
      shared = Object.fromEntries(SHARED_FIELDS.filter(field => field in own).map(field => [field, own[field]]));
      const oldAvatar = path.join(accountFolder(accountId), 'agent', 'avatar.png'), hasAvatar = existsSync(oldAvatar);
      if (!hasAvatar) shared.avatarRevision = '';
      const files: [string, string | Buffer][] = [[sharedFile(), `${JSON.stringify({version: RECORD_VERSION, ...normaliseShared(shared)}, null, 2)}\n`]];
      if (hasAvatar) files.push([avatarFile(), readFileSync(oldAvatar)]);
      write(files);
    }
    // The shared fields come only from the shared file once it exists, a damaged one giving the defaults.
    const version = shared?.version ?? own?.version;
    const record = normaliseRecord({...own, ...shared && normaliseShared({...shared, version}), version});
    // A revision names the shared picture: with its file gone there is none, so no reader is sent to a missing one.
    return record.avatarRevision && !existsSync(avatarFile()) ? {...record, avatarRevision: ''} : record;
  };
  const normaliseShared = (fields: Record<string, unknown>) => {
    const record = normaliseRecord(fields);
    return Object.fromEntries(SHARED_FIELDS.map(field => [field, record[field]]));
  };
  /** The agent's picture, or null when it has none or its file is gone. */
  const avatarPng = (accountId: number): Buffer | null => {
    if (!read(accountId).avatarRevision) return null;
    try {
      return readFileSync(avatarFile());
    } catch {
      return null;
    }
  };
  const change = (accountId: number, apply: (record: AgentRecord) => AgentRecord) => {
    const next = apply(read(accountId));
    save(accountId, next);
    return next;
  };
  return {
    read,
    /** The view the pages see (1). `usable` says whether the home chat still is. */
    view: (record: AgentRecord, usable: boolean) => ({homeSessionId: usable ? record.homeSessionId : null, avatarRevision: record.avatarRevision,
      setupCompleted: record.setupCompleted, cookieBanners: record.cookieBanners, replyStyle: record.replyStyle, isDefault: !record.avatarRevision}),
    /** `agentUpdate` (1.1): an unknown cookie or reply value is ignored; the revision moves. */
    update: (accountId: number, input: {setupCompleted?: boolean; cookieBanners?: string; replyStyle?: string}) => change(accountId, record => ({
      ...record,
      ...typeof input.setupCompleted === 'boolean' ? {setupCompleted: input.setupCompleted} : {},
      ...COOKIE_CHOICES.includes(input.cookieBanners as CookieBanners) ? {cookieBanners: input.cookieBanners as CookieBanners} : {},
      ...REPLY_STYLES.includes(input.replyStyle as ReplyStyle) ? {replyStyle: input.replyStyle as ReplyStyle} : {},
      revision: record.revision + 1,
    })),
    setAvatar: (accountId: number, dataUrl: string) => {
      const bytes = checkAvatar(dataUrl), avatarRevision = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      write([[avatarFile(), bytes]]);
      return change(accountId, record => ({...record, avatarRevision, revision: record.revision + 1}));
    },
    // The revision goes first: a removal cut short leaves a picture nothing names, never a revision with no picture.
    clearAvatar: (accountId: number) => {
      const cleared = change(accountId, record => ({...record, avatarRevision: '', revision: record.revision + 1}));
      boundary.sync(() => rmSync(avatarFile(), {force: true}));
      return cleared;
    },
    avatarPng,
    avatarDataUrl: (accountId: number): string | null => {
      const png = avatarPng(accountId);
      return png && `${DATA_PREFIX}${png.toString('base64')}`;
    },
    /** The account's `aux ask` chat (1.1, `agentSetHome`); not a change to the agent, so the revision stays. */
    setAskChat: (accountId: number, sessionId: string) => change(accountId, record => ({...record, homeSessionId: sessionId})),
    /** A file written into an account's task folder (2): through the boundary, as the record is. */
    writeTaskFile: (file: string, content: string) => write([[file, content]]),
  };
}
