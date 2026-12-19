// Script commands: the person's own scripts listed in Mini, run with one key. A script says how it is shown in comment
// lines near its top, in Raycast's format (`# @raycast.title Deploy`) or with `@aux.` in place of `@raycast.`, so a
// folder of Raycast script commands works as it is. https://github.com/raycast/script-commands#metadata
import {constants} from 'node:fs';
import {access, open, readdir, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';

export type ScriptMode = 'fullOutput' | 'compact' | 'silent' | 'inline';
export type ScriptArgument = {placeholder: string; optional: boolean; secure: boolean; percentEncoded: boolean};
export type ScriptCommand = {
  /** The script's real path: the row's identity, checked again before it runs. */
  path: string;
  title: string;
  mode: ScriptMode;
  packageName?: string | undefined;
  description?: string | undefined;
  /** An emoji, or a URL or path the script gave for its icon. */
  icon?: string | undefined;
  needsConfirmation: boolean;
  currentDirectoryPath?: string | undefined;
  arguments: ScriptArgument[];
};

const MODES: readonly ScriptMode[] = ['fullOutput', 'compact', 'silent', 'inline'];
/** Metadata sits in the first lines; a script is not read past this. */
const HEAD_BYTES = 16_384;
/** Scripts in one folder and the folder below it, at most. */
const SCAN_LIMIT = 500;

/** The metadata of one script's text, or undefined when it has no title (it is not a script command). */
export function parseScriptCommand(file: string, source: string): ScriptCommand | undefined {
  const fields = new Map<string, string>();
  for (const line of source.split('\n').slice(0, 80)) {
    const found = /^\s*(?:#|\/\/|--|;|%|')\s*@(?:raycast|aux)\.([A-Za-z0-9]+)\s+(.+?)\s*$/.exec(line);
    if (found && !fields.has(found[1]!)) fields.set(found[1]!, found[2]!);
  }
  const title = fields.get('title');
  if (!title) return undefined;
  const mode = MODES.find(each => each === fields.get('mode')) ?? 'compact';
  const args: ScriptArgument[] = [];
  for (const key of ['argument1', 'argument2', 'argument3']) {
    const raw = fields.get(key);
    if (!raw) break;
    try {
      const value = JSON.parse(raw) as {placeholder?: unknown; optional?: unknown; type?: unknown; percentEncoded?: unknown};
      args.push({placeholder: typeof value.placeholder === 'string' && value.placeholder ? value.placeholder : key, optional: value.optional === true,
        secure: value.type === 'password', percentEncoded: value.percentEncoded === true});
    } catch {
      break;
    }
  }
  const home = process.env.HOME ?? '';
  const directory = fields.get('currentDirectoryPath')?.replace(/^~(?=$|\/)/, home);
  return {
    path: file, title, mode,
    packageName: fields.get('packageName'),
    description: fields.get('description'),
    icon: fields.get('icon'),
    needsConfirmation: fields.get('needsConfirmation') === 'true',
    currentDirectoryPath: directory && path.isAbsolute(directory) ? directory : undefined,
    arguments: args,
  };
}

/** The start of a script, where its metadata comments are: only that much is read, whatever the file's size. */
async function headOf(file: string): Promise<string> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const {bytesRead} = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return new StringDecoder('utf8').write(buffer.subarray(0, bytesRead));
  } catch {
    return '';
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Every script command in the folders, and the folder one level below each (Raycast's repo groups them that way). */
export async function scanScriptCommands(folders: readonly string[]): Promise<ScriptCommand[]> {
  const found = new Map<string, ScriptCommand>();
  async function scan(folder: string, depth: number) {
    const entries = await readdir(folder, {withFileTypes: true}).catch(() => []);
    for (const entry of entries) {
      if (found.size >= SCAN_LIMIT) return;
      if (entry.name.startsWith('.')) continue;
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (depth < 1) await scan(at, depth + 1);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const real = await realpath(at).catch(() => undefined);
      if (!real || found.has(real)) continue;
      const info = await stat(real).catch(() => undefined);
      if (!info?.isFile() || info.size > 4_000_000) continue;
      if (!await access(real, constants.X_OK).then(() => true, () => false)) continue;
      const command = parseScriptCommand(real, await headOf(real));
      if (command) found.set(real, command);
    }
  }
  for (const folder of folders) if (path.isAbsolute(folder)) await scan(folder, 0);
  return [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
}

/** An argument as the script gets it: percent-encoded when the script asked for that. */
export const argumentValue = (spec: ScriptArgument | undefined, value: string) => spec?.percentEncoded ? encodeURIComponent(value) : value;

/** What Mini shows of a run: the last line for compact and inline, all of it (cut) for full output. */
export function outputFor(mode: ScriptMode, stdout: string, stderr: string): {text: string; last: string} {
  const text = (stdout || stderr).replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  const lines = text.split('\n').filter(line => line.trim());
  const last = lines.at(-1) ?? '';
  return {text: mode === 'fullOutput' ? text.slice(-20_000) : last, last};
}
