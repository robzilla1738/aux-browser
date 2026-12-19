import {AsyncLocalStorage} from 'node:async_hooks';
import {closeSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync} from 'node:fs';
import path from 'node:path';
import {inspect} from 'node:util';
import {consoleWrite} from './stdio.ts';

export type Level = 'debug' | 'info' | 'warn' | 'error' | 'alert';
export type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
  /** An error someone should look at. */
  alert(message: string, fields?: Fields): void;
  /** A logger whose every line also carries `fields`. */
  child(fields: Fields): Logger;
  /** Closes the log file. Lines after this go to the console only. */
  close(): void;
}

const ORDER: Record<Level, number> = {debug: 10, info: 20, warn: 30, error: 40, alert: 50};
const SECRET = /token|secret|password|authorization|cookie|api[-_]?key|signedchallenge|credential/i;
const COLOUR: Record<Level, string> = {debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m', alert: '\x1b[35m'};

/** The attributes of the request being served, for every line written while it runs. */
export const requestScope = new AsyncLocalStorage<Fields>();

/** A value as it may appear in a log line: JSON-safe, with secrets and cycles cut. */
export function loggable(value: unknown, key = '', seen: unknown[] = []): unknown {
  if (key && SECRET.test(key)) return '[redacted]';
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return value.length > 4000 ? `${value.slice(0, 4000)}… (${value.length} characters)` : value;
  if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
  if (seen.includes(value)) return '[Circular]';
  const within = [...seen, value];
  if (value instanceof Error) return {name: value.name, message: value.message, stack: value.stack, ...(value.cause === undefined ? {} : {cause: loggable(value.cause, '', within)})};
  if (within.length > 6) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 100).map(item => loggable(item, '', within));
  if (value instanceof Date) return value.toISOString();
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, loggable(item, name, within)]).filter(([, item]) => item !== undefined));
}

const localDate = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
/** How many days of daily files are kept. */
export const LOG_DAYS = 30;
const DAILY = /^daemon-(\d{4}-\d{2}-\d{2})\.log$/;
/** Removes the daily files from before the last LOG_DAYS days; anything else in the folder is left. One that can't be
 * removed is tried again with the next day's file, and never costs the line being written. */
function pruneDailyFiles(directory: string, at: Date) {
  const oldest = localDate(new Date(at.getFullYear(), at.getMonth(), at.getDate() - LOG_DAYS));
  try {
    for (const name of readdirSync(directory)) {
      const date = DAILY.exec(name)?.[1];
      if (date && date < oldest) unlinkSync(path.join(directory, name));
    }
  } catch {
    // Left for the next day.
  }
}

export interface LoggerOptions {
  /** The folder for daemon-<date>.log; none writes no file. */
  directory?: string | undefined;
  /** Receives each file line instead of a file (tests). */
  write?: ((line: string) => void) | undefined;
  /** Receives each console line; the default is stderr. `false` writes none. */
  console?: ((line: string) => void) | false | undefined;
  fileLevel?: Level;
  consoleLevel?: Level;
  now?: () => Date;
  fields?: Fields;
  boundary?: {sync<T>(write: () => T): T; assertOwner(): void} | undefined;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const {directory, now = () => new Date(), fileLevel = 'info', consoleLevel = 'warn'} = options;
  const colour = options.console === undefined && process.stderr.isTTY;
  const toConsole = options.console === false ? undefined : options.console ?? ((line: string) => consoleWrite(process.stderr, line));
  let descriptor: number | undefined, openDate = '', closed = false;
  const toFile = options.write ?? (directory ? (line: string, at: Date) => {
    if (closed) return;
    const {boundary} = options;
    boundary?.assertOwner();
    const append = () => {
      const date = localDate(at);
      if (descriptor === undefined || date !== openDate) {
        if (descriptor !== undefined) closeSync(descriptor);
        mkdirSync(directory, {recursive: true, mode: 0o700});
        descriptor = openSync(path.join(directory, `daemon-${date}.log`), 'a', 0o600);
        openDate = date;
        pruneDailyFiles(directory, at);
      }
      try {
        writeSync(descriptor, line);
      } catch (error) {
        // Drop the stream so the next line opens it again.
        descriptor = undefined;
        throw error;
      }
    };
    if (boundary) boundary.sync(append);
    else append();
  } : undefined);

  const make = (fixed: Fields): Logger => {
    const emit = (level: Level, message: string, fields?: Fields) => {
      try {
        const at = now(), attributes = loggable({...fixed, ...requestScope.getStore(), ...fields}) as Fields;
        if (toFile && ORDER[level] >= ORDER[fileLevel]) toFile(`${JSON.stringify({t: at.toISOString(), lvl: level, pid: process.pid, msg: message, ...attributes})}\n`, at);
        if (toConsole && ORDER[level] >= ORDER[consoleLevel]) {
          const pairs = Object.entries(attributes).filter(([name]) => name !== 'requestId' || level === 'warn' || level === 'alert')
            .map(([name, value]) => `${name}=${typeof value === 'string' ? value : inspect(value, {depth: 3, colors: colour, breakLength: Infinity})}`);
          const stamp = `${localDate(at)} ${at.toTimeString().slice(0, 8)}`, label = level.toUpperCase().padEnd(5);
          toConsole(`${colour ? `\x1b[90m${stamp}\x1b[0m ${COLOUR[level]}${label}\x1b[0m` : `${stamp} ${label}`} ${message}${pairs.length ? ` ${pairs.join(' ')}` : ''}\n`);
        }
      } catch {
        // A log line that cannot be written must not take the daemon down.
      }
    };
    return {
      debug: (message, fields) => emit('debug', message, fields),
      info: (message, fields) => emit('info', message, fields),
      warn: (message, fields) => emit('warn', message, fields),
      error: (message, fields) => emit('error', message, fields),
      alert: (message, fields) => emit('alert', message, fields),
      child: fields => make({...fixed, ...fields}),
      close() {
        closed = true;
        if (descriptor !== undefined) closeSync(descriptor);
        descriptor = undefined;
      },
    };
  };
  return make(options.fields ?? {});
}
