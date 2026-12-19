import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const MOST_BYTES = 524_288;
const MOST_NAME = 255;
const LEGACY_FILE = 'completion';
const ALIASES: Readonly<Record<string, string>> = {'audio/mp3': 'audio/mpeg', 'audio/wave': 'audio/wav', 'audio/x-wav': 'audio/wav', 'audio/x-pn-wav': 'audio/wav', 'audio/x-m4a': 'audio/mp4'};
/** The types a sound may have, by extension. */
const TYPES: Readonly<Record<string, string>> = {'.aac': 'audio/aac', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'audio/webm'};
const EXTENSIONS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(TYPES).map(([extension, type]) => [type, extension]));

/** A refusal Settings shows as it is. */
export class CompletionSoundError extends Error {}

/** The display name: the basename, trimmed, at most 255 characters; undefined when nothing is left. */
export function soundName(fileName: string): string | undefined {
  const name = path.basename(fileName).trim().slice(0, MOST_NAME);
  return name && name !== '.' && name !== '..' ? name : undefined;
}
const typeOf = (name: string): string | undefined => TYPES[path.extname(name).toLowerCase()];
/** The file on disk: the display name, with its type's extension added when it has none the reader knows. */
const diskName = (name: string, type: string | undefined) => {
  if (typeOf(name) || !type) return name;
  const extension = EXTENSIONS[type]!;
  return `${name.slice(0, MOST_NAME - extension.length)}${extension}`;
};

/** `write` is the write boundary's `sync`: every change to the sounds folder goes through it. */
export function completionSounds(soundsDir: (accountId: number) => string, write: <R>(work: () => R) => R = work => work()) {
  const clear = (accountId: number) => {
    const folder = soundsDir(accountId);
    if (existsSync(folder)) for (const file of readdirSync(folder)) write(() => rmSync(path.join(folder, file), {recursive: true, force: true}));
  };
  return {
    /** Checks a sound and replaces the account's with it; a refusal leaves the old one. */
    write(accountId: number, input: {fileName: string; mimeType: string; data: string}): {fileName: string} {
      const name = soundName(input.fileName);
      if (!name) throw new CompletionSoundError('Sound file name is invalid.');
      const given = input.mimeType.trim().toLowerCase(), type = ALIASES[given] ?? given;
      const accepted = EXTENSIONS[type] ? type : typeOf(name);
      if (!accepted) throw new CompletionSoundError('Use a WAV, MP3, M4A, AAC, OGG, or WebM file.');
      const bytes = Buffer.from(input.data, 'base64');
      if (!bytes.length) throw new CompletionSoundError('Sound file is empty.');
      if (bytes.length > MOST_BYTES) throw new CompletionSoundError('Sound file must be 512 KB or smaller.');
      clear(accountId);
      write(() => {
        mkdirSync(soundsDir(accountId), {recursive: true});
        writeFileSync(path.join(soundsDir(accountId), diskName(name, accepted)), bytes);
      });
      return {fileName: name};
    },
    /** The sound the setting names, or null: no name, an invalid one, a file gone, or one that cannot be read. */
    read(accountId: number, setting: unknown): {fileName: string; mimeType: string; data: string} | null {
      const stored = typeof setting === 'object' && setting !== null ? (setting as {customFileName?: unknown}).customFileName : undefined;
      const name = typeof stored === 'string' ? soundName(stored) : undefined;
      if (!name || name !== stored) return null;
      const folder = soundsDir(accountId);
      // Written with an added extension when its own name had none the reader knows.
      const candidates = typeOf(name) ? [name] : [name, ...Object.values(EXTENSIONS).map(extension => `${name.slice(0, MOST_NAME - extension.length)}${extension}`)];
      let file = candidates.find(candidate => existsSync(path.join(folder, candidate)));
      if (!file && existsSync(path.join(folder, LEGACY_FILE))) {
        write(() => renameSync(path.join(folder, LEGACY_FILE), path.join(folder, name)));
        file = name;
      }
      const type = file && typeOf(file);
      if (!file || !type) return null;
      try {
        return {fileName: name, mimeType: type, data: readFileSync(path.join(folder, file)).toString('base64')};
      } catch {
        return null;
      }
    },
    /** The account's sound, gone. */
    remove: clear,
  };
}
