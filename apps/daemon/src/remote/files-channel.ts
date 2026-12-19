import {createHash, randomUUID, type Hash} from 'node:crypto';
import {constants, createReadStream} from 'node:fs';
import {link, lstat, mkdir, open, realpath, rename, rm, stat, type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import {attachmentName, takenName} from '../data/attachment-name.ts';
import {ATTACH_BY_PATH_LIMIT} from '../data/attachments.ts';
import {evidencePath, QUESTION_EVIDENCE_BYTES, questionEvidenceFile, questionEvidenceRequest, type Request as QuestionRequest} from '../data/question-evidence.ts';
import {CODEX_IMAGE_PATH, type CodexImageReceipt} from '../data/codex-image-receipts.ts';
import {sniffImage} from '../tools/files.ts';
import type {LocalSocket} from './host-link.ts';

/** A file crossing Remote Control may be as large as one attached on the Mac (100 MiB). It crosses in `CHUNK_BYTES` frames,
 * each its own message, so the relay's per-message reassembly cap (32 MiB) never applies to the file as a whole. */
export const FILE_CAP_BYTES = ATTACH_BY_PATH_LIMIT;
export const CHUNK_BYTES = 49_152;
export const FILE_TEXT = Object.freeze({
  invalid: 'Invalid file frame', busy: 'An upload is already in progress', cap: 'File exceeds Remote Control attachment cap', noUpload: 'No matching upload',
  over: 'Attachment upload exceeded declared size', short: 'Attachment upload ended short of declared size', finishFirst: 'Finish the in-flight upload first',
  onlyAttachments: 'Remote Control can only read session attachments', failed: 'Remote Control file transfer failed',
  changed: 'The attachment does not match the upload receipt',
  questionGone: 'This question is no longer waiting for an answer.',
});
const escapes = (asked: string) => `Path "${asked}" escapes the session directory`;
const CONFIRM_SHOT = /^(?:\.\/)?artifacts\/\.confirm\/confirm-[0-9a-f]{12}\.png$/;

const NO_LINKS = process.platform === 'darwin' ? 0x2000_0000 : constants.O_NOFOLLOW;

type Frame = {op?: unknown; id?: unknown; name?: unknown; mimeType?: unknown; size?: unknown; data?: unknown; path?: unknown; sha256?: unknown; question?: unknown};
type Upload = {id: string; name: string; mimeType: string; size: number; received: number; part: string; file: FileHandle;
  receipt?: {digest: string; received: Hash}; question?: {request: QuestionRequest; displayName: string}};

type StoredUpload = {id: string; type: 'file'; name: string; mimeType: string; path: string};

export function createFilesChannel({chatId, exists, taskDir, write, uploaded, recoverAttachment, questionPending, generatedImageReceipt, log}: {
  chatId: string;
  /** Whether the chat is the account's. */
  exists(): boolean;
  /** The chat's task folder. */
  taskDir: string;
  /** Runs a write inside the daemon's write boundary (`awaited`). */
  write<T>(work: () => Promise<T>): Promise<T>;
  /** Register a completed local attachment for retryable backup. */
  uploaded?(attachment: StoredUpload): Promise<void>;
  recoverAttachment?(relative: string): Promise<string | null>;
  questionPending?(request: QuestionRequest): boolean;
  generatedImageReceipt?(path: string): Promise<CodexImageReceipt | undefined>;
  log(message: string, fields?: Record<string, unknown>): void;
}): LocalSocket {
  const toPhone = new Set<(text: string) => unknown>(), closed = new Set<(code: number, reason: string) => void>();
  let queue: Promise<unknown> = Promise.resolve(), ended = false, upload: Upload | undefined;
  const send = (frame: object) => {
    if (ended) return;
    const waiting: Promise<void>[] = [];
    for (const listener of toPhone) {
      const sent = listener(JSON.stringify(frame));
      if (sent && typeof (sent as Promise<void>).then === 'function') waiting.push(sent as Promise<void>);
    }
    if (waiting.length) return Promise.all(waiting).then(() => undefined);
  };
  const notify = (frame: object) => void send(frame)?.catch(() => {});
  const found = exists();
  // The chat first: an unknown one gets one error, and the stream stays open with every later frame ignored.
  queueMicrotask(() => notify(found ? {op: 'ready'} : {op: 'error', message: `Session not found: ${chatId}`}));

  const abort = async () => {
    const open = upload;
    upload = undefined;
    if (!open) return;
    await open.file.close().catch(() => {});
    await write(() => rm(open.part, {force: true})).catch(() => {});
  };
  const taken = (file: string) => lstat(file).then(() => true, () => false);

  const folder = path.join(taskDir, 'attachments');
  const uploadFolder = path.join(folder, '.incoming');
  const uploadedFile = (id: string, name: string, mimeType: string): StoredUpload => ({id, type: 'file', name, mimeType, path: `./attachments/${name}`});

  async function finish(attachment: StoredUpload, question?: Upload['question']) {
    if (question && !questionPending?.(question.request)) throw Error(FILE_TEXT.questionGone);
    if (!question) await uploaded?.(attachment).catch(error => log('[Aux cloud] Attachment remains local; backup could not be queued',
      {chatId, error: (error as Error).message}));
    notify({op: 'done', id: attachment.id, attachment});
  }

  async function receiptMatches(file: string, size: number, digest: string) {
    const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return false;
    if (!entry.isFile() || entry.size !== size) throw Error(FILE_TEXT.changed);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    if (hash.digest('hex') !== digest) throw Error(FILE_TEXT.changed);
    return true;
  }

  async function put({id, name, mimeType, size, sha256, question}: {id: string; name: string; mimeType: string; size: number; sha256?: string; question?: unknown}) {
    if (upload) throw Error(FILE_TEXT.busy);
    if (size > FILE_CAP_BYTES) throw Error(FILE_TEXT.cap);
    let chosen = attachmentName(name, mimeType);
    let evidence: Upload['question'];
    if (question !== undefined) {
      const request = questionEvidenceRequest.safeParse(question), file = questionEvidenceFile.safeParse({id, type: 'file', name, mimeType});
      if (!request.success || !file.success || !sha256) throw Error(FILE_TEXT.invalid);
      if (size > QUESTION_EVIDENCE_BYTES) throw Error('Question evidence can be up to 10 MB per file.');
      if (!questionPending?.(request.data)) throw Error(FILE_TEXT.questionGone);
      evidence = {request: request.data, displayName: file.data.name};
      chosen = path.basename(evidencePath(request.data, file.data));
    }
    if (sha256) {
      // Include the full sender-generated ID and preserve the extension for type detection on the Mac.
      const extension = path.extname(chosen).slice(0, 30);
      const stem = path.basename(chosen, path.extname(chosen)).slice(0, 180);
      if (!evidence) chosen = takenName(`${stem}${extension}`, id);
      if (await receiptMatches(path.join(folder, chosen), size, sha256)) {
        const attachment = uploadedFile(id, chosen, mimeType);
        return finish({...attachment, name: evidence?.displayName ?? attachment.name}, evidence);
      }
      await write(() => mkdir(uploadFolder, {recursive: true}));
    } else {
      await write(() => mkdir(folder, {recursive: true}));
      if (await taken(path.join(folder, chosen)) || await taken(path.join(folder, `${chosen}.part`))) chosen = takenName(chosen, id);
    }
    const part = sha256 ? path.join(uploadFolder, randomUUID()) : path.join(folder, `${chosen}.part`);
    upload = {id, name: chosen, mimeType, size, received: 0, part, file: await write(() => open(part, 'wx')),
      ...sha256 ? {receipt: {digest: sha256, received: createHash('sha256')}} : {},
      ...evidence ? {question: evidence} : {}};
    if (ended) return abort();
    notify({op: 'ack', id, received: 0});
  }
  async function chunk(id: string, data: string) {
    if (!upload || upload.id !== id) throw Error(FILE_TEXT.noUpload);
    const bytes = Buffer.from(data, 'base64'), current = upload;
    if (current.received + bytes.length > current.size) throw Error(FILE_TEXT.over);
    await write(() => current.file.writeFile(bytes));
    current.receipt?.received.update(bytes);
    current.received += bytes.length;
    notify({op: 'ack', id, received: current.received});
  }
  async function end(id: string) {
    if (!upload || upload.id !== id) throw Error(FILE_TEXT.noUpload);
    if (upload.received < upload.size) throw Error(FILE_TEXT.short);
    const done = upload;
    upload = undefined;
    const final = path.join(folder, done.name);
    try {
      await done.file.close();
      if (done.question && !questionPending?.(done.question.request)) throw Error(FILE_TEXT.questionGone);
      if (done.receipt) {
        const {digest, received} = done.receipt;
        if (received.digest('hex') !== digest) throw Error(FILE_TEXT.changed);
        try {
          // Another stream may have finished the same upload. Atomic link keeps the first completed copy.
          await write(() => link(done.part, final));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !await receiptMatches(final, done.size, digest)) throw error;
        }
      } else {
        await write(() => rename(done.part, final));
      }
    } finally {
      await write(() => rm(done.part, {force: true}));
    }
    const attachment = uploadedFile(id, done.name, done.mimeType);
    await finish({...attachment, name: done.question?.displayName ?? attachment.name}, done.question);
  }
  async function sendFile(id: string, pieces: AsyncIterable<Buffer>, size: number) {
    for await (const piece of pieces) {
      if (ended) return;
      await send({op: 'chunk', id, data: piece.toString('base64')});
    }
    await send({op: 'end', id, bytes: size});
  }

  async function get(id: string, asked: string) {
    if (upload) throw Error(FILE_TEXT.finishFirst);
    if (CODEX_IMAGE_PATH.test(asked)) {
      const root = await realpath(taskDir), file = path.join(root, asked);
      if (await realpath(file) !== file) throw Error(FILE_TEXT.onlyAttachments);
      const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | NO_LINKS);
      try {
        const entry = await handle.stat();
        if (!entry.isFile()) throw Error(FILE_TEXT.onlyAttachments);
        const {size} = entry;
        const receipt = await generatedImageReceipt?.(asked);
        if (!receipt || receipt.bytes !== size) throw Error(FILE_TEXT.onlyAttachments);
        const head = Buffer.alloc(12);
        await handle.read(head, 0, head.length, 0);
        if (sniffImage(head) !== receipt.mimeType) throw Error(FILE_TEXT.changed);
        return await sendFile(id, handle.createReadStream({start: 0, end: size - 1, highWaterMark: CHUNK_BYTES, autoClose: false}), size);
      } finally {
        await handle.close();
      }
    }
    const file = await readable(asked).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || !recoverAttachment) throw error;
      const restored = await recoverAttachment(asked);
      if (!restored) throw error;
      return readable(restored);
    });
    const {size} = await stat(file);
    if (size > FILE_CAP_BYTES) throw Error(FILE_TEXT.cap);
    return sendFile(id, createReadStream(file, {highWaterMark: CHUNK_BYTES}), size);
  }
  /** A path the phone may read: an Ask-first card's screenshot, or a file under the chat's `attachments/`, inside its folder
   * even through links. */
  async function readable(asked: string) {
    const root = await realpath(taskDir);
    const inside = (folder: string, target: string) => target === folder || target.startsWith(`${folder}${path.sep}`);
    if (CONFIRM_SHOT.test(asked)) return path.join(root, asked.replace(/^\.\//, ''));
    const relative = asked.replace(/\\/g, '/').replace(/^\.\//, ''), target = path.resolve(root, relative);
    if (!inside(root, target)) throw Error(escapes(asked));
    if (!relative.startsWith('attachments/') || !inside(path.join(root, 'attachments'), target) || inside(path.join(root, 'attachments', '.incoming'), target))
      throw Error(FILE_TEXT.onlyAttachments);
    const real = await realpath(target);
    if (!inside(root, real)) throw Error(escapes(asked));
    if (!inside(path.join(root, 'attachments'), real) || inside(path.join(root, 'attachments', '.incoming'), real)) throw Error(FILE_TEXT.onlyAttachments);
    return real;
  }

  async function handle(text: string) {
    if (ended || !found) return;
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      return notify({op: 'error', message: FILE_TEXT.invalid});
    }
    const id = typeof frame.id === 'string' && frame.id ? frame.id : undefined;
    try {
      if (frame.op === 'put' && id && typeof frame.name === 'string' && typeof frame.mimeType === 'string' && Number.isSafeInteger(frame.size) && (frame.size as number) >= 0
        && (frame.size as number) <= FILE_CAP_BYTES) {
        const {sha256} = frame;
        if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)
          || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) throw Error(FILE_TEXT.invalid);
        return await put({id, name: frame.name, mimeType: frame.mimeType, size: frame.size as number, question: frame.question, ...sha256 === undefined ? {} : {sha256}});
      }
      if (frame.op === 'put' && id && Number.isSafeInteger(frame.size) && (frame.size as number) > FILE_CAP_BYTES) throw Error(FILE_TEXT.cap);
      if (frame.op === 'chunk' && id && typeof frame.data === 'string') return await chunk(id, frame.data);
      if (frame.op === 'end' && id) return await end(id);
      if (frame.op === 'get' && id && typeof frame.path === 'string') return await get(id, frame.path);
      notify({op: 'error', message: FILE_TEXT.invalid});
    } catch (error) {
      log('[RemoteControl] file channel failed', {error: error instanceof Error ? error.message : String(error)});
      await abort();
      notify({op: 'error', ...id ? {id} : {}, message: error instanceof Error && error.message ? error.message : FILE_TEXT.failed});
    }
  }

  return {
      send: text => void (queue = queue.then(() => handle(text)).catch(error => {
      log('[RemoteControl] file channel queue failed', {error: error instanceof Error ? error.message : String(error)});
    })),
    close(code = 1000, reason = '') {
      if (ended) return;
      ended = true;
      void abort();
      for (const listener of closed) listener(code, reason);
    },
    onMessage: listener => void toPhone.add(listener),
    onClose: listener => void closed.add(listener),
  };
}
