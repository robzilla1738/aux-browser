import path from 'node:path';
import {Readable} from 'node:stream';
import {realPath} from '../engine/permissions.ts';

export const REPL_FILE_TEXT = Object.freeze({
  noHook: 'An active original file.access permission hook is required',
  noReceipt: 'The original file.access permission receipt is required',
  incomplete: 'Native download snapshot is incomplete',
  noDownload: 'Original native download is required',
  noOwnerDownload: 'Original selected download session is required',
  noOwnerSave: 'Original selected browser download session is required',
  noOwnerUpload: 'The original selected browser session is required for upload',
  noOwnerRecording: 'The original selected browser recording owner is required',
  explicitOwner: 'Use an explicitly chosen file/output owner for browser file paths.',
  closing: 'The original browser REPL is closing.',
  tooLarge: 'This browser build writes files of 64 MiB at most in one piece, and this one is larger.',
});
export const DOWNLOAD_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
/** What one buffer the native session publishes at once may hold (its `publishBrowserDownload`). */
export const WHOLE_FILE_BYTES = 64 * 1024 * 1024;
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
/** The bytes asked of the browser per read of a download being streamed to disk. */
export const DOWNLOAD_SEGMENT_BYTES = 16 * 1024 * 1024;
export const local = (asked: string) => asked.startsWith('/tmp/') ? path.join('tmp', path.basename(asked)) : asked;
const escapes = (asked: string) => `Path "${asked}" escapes the session directory`;

/** The native selected session's file members (3b), as the native host gives them; Aux never reimplements them. */
/** A file being written to disk in pieces through the native session (its `openWriteFile`). */
export interface NativeFileWriter {
  write(bytes: Buffer): number;
  publish(): string;
  abort(): void;
}
/** A file being read in pieces through the native session (its `openReadFile`): each `read()` answers the next piece (at
 * most 512 KiB) of one stable regular file, and `close()` throws when the file changed while it was read. */
export interface NativeFileReader {
  read(): Buffer;
  close(): void;
  readonly size: number;
}
export interface NativeFileScope {
  publishBrowserDownload(bytes: Buffer, name: string, destination?: string): string;
  openWriteFile?(name: string, destination?: string): NativeFileWriter;
  openReadFile(file: string): NativeFileReader;
  publishOwnedBrowserDownload(bytes: Buffer, name: string, destination: string): {path: string; remove(): void};
  assertTaskSessionPath(dir: string): void;
  awaited<T>(work: () => T | Promise<T>): Promise<T>;
}
export type FileAccess = {toolCallId: string; path: string; mode: 'read' | 'write'; source: string};

/** A download's stream for a REPL step: an error (the file changed, the REPL closed) is thrown by the next `read()` and
 * rejects `toArray()`. It never goes out as an 'error' event nobody listens to, which would end the daemon. */
class DownloadStream extends Readable {
  constructor(options: ConstructorParameters<typeof Readable>[0]) {
    super(options);
    this.on('error', () => {});
  }
  override read(size?: number) {
    const value: unknown = super.read(size);
    if (this.errored) throw this.errored;
    return value;
  }
}

/** One part of a file being uploaded: the `index`th file's bytes from where the last part ended. Every file sends at least
 * one part, an empty file one empty part. */
export type UploadPart = {index: number; bytes: Buffer};

/** One segment of a download read from the browser: base64 chunks from `offset` to `nextOffset` of one snapshot. */
export type DownloadSegment = {downloadId: number; filename: string; size: number; snapshot?: string; offset: number; nextOffset: number; eof: boolean; chunks: string[]};

export function createReplFiles({scope, taskDir, sharedTaskDir, permit, permitOutside, directTmp, toolCallId, admit = () => {}}: {
  /** The chat's native selected session; without one (outside Aux) every operation is refused. */
  scope: NativeFileScope | undefined;
  taskDir: string;
  /** The chat's shared task folder, the second root a path may resolve inside. */
  sharedTaskDir?: string | undefined;
  /** The file.access hook: the chat's permission for the path (a card when the rule asks; a refusal throws). */
  permit?: ((access: FileAccess) => void | Promise<void>) | undefined;
  /** An absolute path outside the chat's folders, read or written: the chat's own file permission for it, asking the person
   * where that permission asks (Full access reaches anywhere but Aux's own folders; Read only writes nothing). */
  permitOutside?: ((access: FileAccess) => Promise<void>) | undefined;
  /** When true (e.g. Full access), `/tmp/...` paths resolve directly to the system `/tmp/` instead of mapping to the
   * chat's `tmp/` folder, so shell tools like `ls /tmp/...` see the exact file. */
  directTmp?: (() => boolean) | undefined;
  /** The REPL tool call running now. */
  toolCallId(): string | undefined;
  /** The admission checks before every operation (the originals, the native session current). */
  admit?: () => void;
}) {
  let receipts: {tool: string; paths: Map<string, number>} | undefined, closing = false;
  const pending = new Set<Promise<unknown>>(), downloads = new Set<string>(), streams = new Set<Readable>();
  const roots = [taskDir, ...sharedTaskDir ? [sharedTaskDir] : []].map(root => path.resolve(root));
  const mapPath = (asked: string) => asked.startsWith('/tmp/') && !(permitOutside && directTmp?.()) ? local(asked) : asked;

  const inside = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);
  /** `resolvePath`: against the task folder, else the shared one; leaving both is refused. */
  function resolvePath(asked: string) {
    for (const root of roots) {
      const target = path.resolve(root, asked);
      if (inside(root, target)) return target;
    }
    throw new Error(escapes(asked));
  }
  /** Before every operation: not closing, the admission's originals, the native session current at the chat's folder. */
  function check() {
    if (closing) throw new Error(REPL_FILE_TEXT.closing);
    admit();
    scope?.assertTaskSessionPath(taskDir);
  }
  /** Tracked, so closing waits for it. */
  const track = <T>(work: Promise<T>) => {
    const kept = work.then(() => {}, () => {});
    pending.add(kept);
    void kept.then(() => pending.delete(kept));
    return work;
  };
  function consume(mode: 'read' | 'write', absolute: string) {
    const tool = toolCallId(), key = `${mode}:${absolute}`, count = receipts?.paths.get(key) ?? 0;
    if (!tool || receipts?.tool !== tool || count <= 0) throw new Error(REPL_FILE_TEXT.noReceipt);
    receipts.paths.set(key, count - 1);
  }
  const publish = (bytes: Buffer, name: string, destination?: string) => scope!.awaited(() => destination === undefined
    ? scope!.publishBrowserDownload(bytes, name)
    : scope!.publishBrowserDownload(bytes, name, destination));

  /** Bytes made inside `awaited` (a screenshot, a printed PDF), then the receipt used and the file published at the path the
   * chat's permission let through. Answers the bytes. */
  function written(asked: string, take: () => Promise<Uint8Array>, source: string) {
    return track((async () => {
      check();
      if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerSave);
      const destination = await ensurePath(mapPath(asked), 'write', source);
      const bytes = Buffer.from(await scope.awaited(take));
      consume('write', destination);
      await publish(bytes, path.basename(destination), destination);
      return bytes;
    })());
  }
  /** `ensurePath` (3b): the path resolved, the chat's permission asked through the hook, one receipt recorded. */
  async function ensurePath(asked: string, mode: 'read' | 'write', source: string) {
    const external = path.isAbsolute(asked) && !roots.some(root => inside(realPath(root), realPath(asked)));
    const absolute = external && permitOutside ? realPath(asked) : resolvePath(asked);
    const ask = external ? permitOutside : permit;
    const tool = toolCallId();
    if (!ask || !tool) throw new Error(REPL_FILE_TEXT.noHook);
    await ask({toolCallId: tool, path: absolute, mode, source});
    check();
    if (toolCallId() !== tool || (external && realPath(asked) !== absolute)) throw new Error(REPL_FILE_TEXT.noReceipt);
    if (receipts?.tool !== tool) receipts = {tool, paths: new Map()};
    receipts.paths.set(`${mode}:${absolute}`, (receipts.paths.get(`${mode}:${absolute}`) ?? 0) + 1);
    return absolute;
  }

  /** A file read whole through its native reader, then closed (which checks it didn't change while it was read). */
  function whole(reader: NativeFileReader) {
    const bytes = Buffer.alloc(reader.size);
    try {
      for (let done = 0; done < reader.size;) {
        const piece = reader.read();
        if (!piece.length) throw new Error(REPL_FILE_TEXT.incomplete);
        done += piece.copy(bytes, done);
      }
    } catch (error) {
      try { reader.close(); } catch {}
      throw error;
    }
    reader.close();
    return bytes;
  }

  return {
    ensurePath, resolvePath,
    /** Authorizes a removable recording once (when recording starts), returning a single-use publisher so `stop()` neither
     * prompts a second time nor loses the recording if the tab detaches between steps. */
    async reserveOwned(asked: string, source = 'page.video') {
      check();
      if (!scope || typeof scope.publishOwnedBrowserDownload !== 'function') throw new Error(REPL_FILE_TEXT.noOwnerRecording);
      const absolute = await ensurePath(mapPath(asked), 'write', source);
      consume('write', absolute);
      let used = false;
      const claim = () => {
        if (used) throw new Error(REPL_FILE_TEXT.noReceipt);
        used = true;
        check();
      };
      return {
        path: absolute,
        publish(bytes: Uint8Array) {
          return track((async () => {
            claim();
            const published = await scope.awaited(() => scope.publishOwnedBrowserDownload(Buffer.from(bytes), path.basename(absolute), absolute));
            return {path: published.path, remove: () => track((async () => {
              check();
              const target = await ensurePath(published.path, 'write', 'page.video.delete');
              consume('write', target);
              await scope.awaited(() => published.remove());
            })())};
          })());
        },
        save(bytes: Uint8Array) {
          return track((async () => {
            claim();
            await publish(Buffer.from(bytes), path.basename(absolute), absolute);
            return absolute;
          })());
        },
      };
    },
    /** A removable recording retains this publication's native identity, even if its path is reused. */
    saveOwned(asked: string, bytes: Uint8Array) {
      return track((async () => {
        check();
        if (!scope || typeof scope.publishOwnedBrowserDownload !== 'function') throw new Error(REPL_FILE_TEXT.noOwnerRecording);
        const absolute = await ensurePath(mapPath(asked), 'write', 'page.video');
        consume('write', absolute);
        const published = await scope.awaited(() => scope.publishOwnedBrowserDownload(Buffer.from(bytes), path.basename(absolute), absolute));
        return {path: published.path, remove: () => track((async () => {
          check();
          const target = await ensurePath(published.path, 'write', 'page.video.delete');
          consume('write', target);
          await scope.awaited(() => published.remove());
        })())};
      })());
    },
    /** The page world's `save(file, bytes)`: answers the destination. */
    save(asked: string, bytes: Uint8Array) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerSave);
        const destination = await ensurePath(mapPath(asked), 'write', 'repl.browse');
        consume('write', destination);
        const published = await publish(Buffer.from(bytes), path.basename(destination), destination);
        return published || destination;
      })());
    },
    /** A large capture (a trace, a profile, a heap snapshot) written a piece at a time through the native writer as it is
     * read from disk, so no more than one piece is held in memory. Without the native writer (an older host) it is
     * published whole when it fits one buffer. Answers the destination. */
    saveStream(asked: string, pieces: AsyncIterable<Uint8Array>) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerSave);
        const destination = await ensurePath(mapPath(asked), 'write', 'repl.browse');
        consume('write', destination);
        if (!scope.openWriteFile) {
          const held: Buffer[] = [];
          let size = 0;
          for await (const piece of pieces) if ((size += piece.length) > WHOLE_FILE_BYTES) throw new Error(REPL_FILE_TEXT.tooLarge); else held.push(Buffer.from(piece));
          await publish(Buffer.concat(held), path.basename(destination), destination);
          return destination;
        }
        const writer = await scope.awaited(() => scope.openWriteFile!(path.basename(destination), destination));
        try {
          for await (const piece of pieces) {
            check();
            await scope.awaited(() => writer.write(Buffer.from(piece)));
          }
          return await scope.awaited(() => writer.publish());
        } catch (error) {
          await scope.awaited(() => writer.abort()).catch(() => {});
          throw error;
        }
      })());
    },
    /** `page.screenshot({path})`: the bytes taken inside `awaited`, then the receipt used and the file published. Answers the bytes. */
    screenshot(asked: string, take: () => Promise<Uint8Array>) {
      return written(asked, take, 'page.screenshot');
    },
    /** `page.pdf({path})`: as a screenshot, the printed bytes written at the path. Answers the bytes. */
    pdf(asked: string, take: () => Promise<Uint8Array>) {
      return written(asked, take, 'page.pdf');
    },
    /** A finished download (`Aux.waitBoundDownload`): the chunks joined and checked, published into the chat's artifacts. */
    finishedDownload({downloadId, filename, size, chunks}: {downloadId: number; filename: string; size: number; chunks: string[]}) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerDownload);
        const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk, 'base64')));
        if (bytes.length !== size || bytes.length > WHOLE_FILE_BYTES) throw new Error(REPL_FILE_TEXT.incomplete);
        const absolutePath = await publish(bytes, filename);
        downloads.add(absolutePath);
        return {downloadId, absolutePath};
      })());
    },
    /** A download streamed to disk: `next` reads the browser's download one segment at a time, each written straight to a
     * native stage in the chat's artifacts, published once the last byte of the one snapshot has arrived. Without the
     * native writer (an older host) a download that fits one buffer is published whole. */
    streamedDownload(first: DownloadSegment, next: (offset: number, snapshot: string | undefined) => Promise<DownloadSegment>) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerDownload);
        if (first.size > DOWNLOAD_LIMIT_BYTES || first.offset !== 0) throw new Error(REPL_FILE_TEXT.incomplete);
        const writer = scope.openWriteFile ? await scope.awaited(() => scope.openWriteFile!(first.filename)) : undefined;
        const held: Buffer[] = [];
        let segment = first, received = 0;
        try {
          for (;;) {
            const bytes = Buffer.concat(segment.chunks.map(chunk => Buffer.from(chunk, 'base64')));
            const consistent = segment.offset === received && bytes.length === segment.nextOffset - segment.offset && segment.size === first.size &&
              segment.snapshot === first.snapshot && segment.eof === (segment.nextOffset === first.size);
            if (!consistent) throw new Error(REPL_FILE_TEXT.incomplete);
            received = segment.nextOffset;
            if (writer) await scope.awaited(() => writer.write(bytes));
            else if (received > WHOLE_FILE_BYTES) throw new Error(REPL_FILE_TEXT.incomplete);
            else held.push(bytes);
            if (segment.eof) break;
            if (!bytes.length) throw new Error(REPL_FILE_TEXT.incomplete);
            check();
            segment = await next(received, first.snapshot);
          }
          const absolutePath = writer ? await scope.awaited(() => writer.publish()) : await publish(Buffer.concat(held), first.filename);
          downloads.add(absolutePath);
          return {downloadId: first.downloadId, absolutePath};
        } catch (error) {
          if (writer) await scope.awaited(() => writer.abort()).catch(() => {});
          throw error;
        }
      })());
    },
    /** `download.saveAs(path)`: a relative path under the chat's `artifacts/`; the download read and published there. */
    saveAs(source: string, asked: string) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerSave);
        const destination = await ensurePath(path.isAbsolute(asked) ? asked : path.join('artifacts', asked), 'write', 'download.saveAs');
        if (destination === source) return destination;
        consume('write', destination);
        if (!downloads.has(source)) throw new Error(REPL_FILE_TEXT.noDownload);
        // A download of any size is copied a piece at a time when the native session can write in pieces.
        if (scope.openWriteFile) return scope.awaited(() => {
          scope.assertTaskSessionPath(source);
          const reader = scope.openReadFile(source), writer = scope.openWriteFile!(path.basename(destination), destination);
          try {
            for (let done = 0; done < reader.size;) {
              const piece = reader.read();
              if (!piece.length) throw new Error(REPL_FILE_TEXT.incomplete);
              writer.write(piece);
              done += piece.length;
            }
            reader.close();
            return writer.publish();
          } catch (error) {
            writer.abort();
            try { reader.close(); } catch {}
            throw error;
          }
        });
        return scope.awaited(() => {
          scope.assertTaskSessionPath(source);
          return scope.publishBrowserDownload(whole(scope.openReadFile(source)), path.basename(destination), destination);
        });
      })());
    },
    /** A file the agent names, read whole through the native session after its read permission and receipt (the REPL's
     * `load`: a screenshot baseline, a saved profile). Its bytes are for the daemon's own code, held as one Buffer. */
    load(asked: string) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerUpload);
        const absolute = await ensurePath(mapPath(asked), 'read', 'repl.browse');
        consume('read', absolute);
        return scope.awaited(() => new Uint8Array(whole(scope.openReadFile(absolute))));
      })());
    },
    /** A finished download as a stream (`download.createReadStream()`): each `read()` answers the next native piece (at
     * most 512 KiB), so a download of any size is read without being held whole, and the REPL's memory holds only what
     * the step keeps. The file must stay as it was published; closing the REPL ends the stream. */
    readDownload(source: string) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerDownload);
        const reader = await scope.awaited(() => {
          if (!downloads.has(source)) throw new Error(REPL_FILE_TEXT.noDownload);
          scope.assertTaskSessionPath(source);
          return scope.openReadFile(source);
        });
        let done = 0, open = true;
        const stream: Readable = new DownloadStream({
          read() {
            try {
              if (done >= reader.size) {
                open = false;
                reader.close();
                streams.delete(stream);
                this.push(null);
                return;
              }
              check();
              const piece = reader.read();
              if (!piece.length) throw new Error(REPL_FILE_TEXT.incomplete);
              done += piece.length;
              this.push(piece);
            } catch (error) {
              this.destroy(error as Error);
            }
          },
          destroy(error, callback) {
            streams.delete(stream);
            if (open) {
              open = false;
              try { reader.close(); } catch {}
            }
            callback(error);
          },
        });
        streams.add(stream);
        return stream;
      })());
    },
    /** `locator.setInputFiles(paths)`: each path's permission and receipt, then each file read through the native session
     * a piece at a time and handed to `send` in parts of at most `UPLOAD_PART_BYTES`, so no file is held whole. A file
     * that changed while it was read fails the upload (the reader's `close`). Answers each file's name and size. */
    setInputFiles(paths: readonly string[], send: (part: UploadPart) => Promise<void>) {
      return track((async () => {
        check();
        if (!scope) throw new Error(REPL_FILE_TEXT.noOwnerUpload);
        const absolute: string[] = [];
        for (const asked of paths) absolute.push(await ensurePath(asked, 'read', 'locator.setInputFiles'));
        for (const file of absolute) consume('read', file);
        const owner = toolCallId(), current = () => {
          check();
          if (!owner || owner !== toolCallId()) throw new Error(REPL_FILE_TEXT.noReceipt);
        };
        const sent: {name: string; size: number}[] = [];
        for (const [index, file] of absolute.entries()) {
          current();
          if (path.isAbsolute(paths[index]!) && realPath(paths[index]!) !== realPath(file)) throw new Error(REPL_FILE_TEXT.noReceipt);
          const reader = await scope.awaited(() => scope.openReadFile(file));
          try {
            let done = 0;
            do {
              current();
              const bytes = await scope.awaited(() => {
                const pieces: Buffer[] = [];
                for (let length = 0; length < UPLOAD_PART_BYTES && done < reader.size;) {
                  const piece = reader.read();
                  if (!piece.length) throw new Error(REPL_FILE_TEXT.incomplete);
                  pieces.push(piece);
                  length += piece.length;
                  done += piece.length;
                }
                return Buffer.concat(pieces);
              });
              await send({index, bytes});
            } while (done < reader.size);
            await scope.awaited(() => reader.close());
          } catch (error) {
            try { reader.close(); } catch {}
            throw error;
          }
          sent.push({name: path.basename(realPath(file)), size: reader.size});
        }
        return sent;
      })());
    },
    /** Closing: nothing new is admitted, every open download stream is ended, every pending operation is waited for. */
    async close() {
      closing = true;
      for (const stream of [...streams]) stream.destroy(new Error(REPL_FILE_TEXT.closing));
      while (pending.size) await Promise.all([...pending]);
    },
  };
}
export type ReplFiles = ReturnType<typeof createReplFiles>;
