/* See THIRD_PARTY.md for applicable source credits. */
import {closeSync, createReadStream, existsSync, write as fsWrite} from 'node:fs';
import {createRequire} from 'node:module';
import {constants as osConstants} from 'node:os';
import path from 'node:path';
import {directLauncher, type Launched, type Launcher} from '../direct-launcher.ts';

/** What the daemon uses of `node-pty`. */
export interface PtyModule {
  spawn(file: string, args: string[], options: {name: string; cols: number; rows: number; cwd: string; env: Record<string, string>; unconfined?: boolean}): {
    pid: number;
    onData(listener: (data: string) => void): unknown;
    onExit(listener: (exit: {exitCode: number; signal?: number}) => void): unknown;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void;
  };
}
/** A session's process on a terminal: the launcher's shape, plus input and a size. */
export interface Terminal extends Launched {
  write(data: string): void;
  resize(cols: number, rows: number): void;
}

const unavailable = (reason: string) => Object.assign(new Error(`PTY_UNAVAILABLE: ${reason}`), {code: 'PTY_UNAVAILABLE'});
export const TERMINAL_ENV = Object.freeze({TERM: 'xterm-256color', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat'});

/** Streaming ANSI/CSI terminal query responder (~100-line state machine).
 * Answers terminal queries across arbitrary chunk boundaries and strips answered queries from captured output. */
export class PtyQueryResponder {
  readonly #respond: (reply: string) => void;
  #cols: number;
  #rows: number;
  #cursorRow = 1;
  #cursorCol = 1;
  #state: 'normal' | 'esc' | 'csi' = 'normal';
  #csiBuf = '';

  constructor(respond: (reply: string) => void, {cols = 80, rows = 24}: {cols?: number; rows?: number} = {}) {
    this.#respond = respond;
    this.#cols = Math.max(1, Math.trunc(cols));
    this.#rows = Math.max(1, Math.trunc(rows));
  }

  resize(cols: number, rows: number): void {
    this.#cols = Math.max(1, Math.trunc(cols));
    this.#rows = Math.max(1, Math.trunc(rows));
    this.#cursorRow = Math.min(this.#cursorRow, this.#rows);
    this.#cursorCol = Math.min(this.#cursorCol, this.#cols);
  }

  /** Processes a chunk of PTY output: replies to terminal queries and returns cleaned output with queries stripped. */
  feed(chunk: string): string {
    let out = '';
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      const code = ch.charCodeAt(0);
      if (this.#state === 'normal') {
        if (code === 0x1b) {
          this.#state = 'esc';
        } else {
          this.#trackChar(ch);
          out += ch;
        }
        continue;
      }
      if (this.#state === 'esc') {
        if (ch === '[') {
          this.#state = 'csi';
          this.#csiBuf = '';
        } else {
          out += `\x1b${ch}`;
          this.#state = 'normal';
        }
        continue;
      }
      // Inside CSI: parameter/intermediate bytes 0x20..0x3f, final byte 0x40..0x7e.
      if (code >= 0x40 && code <= 0x7e) {
        const body = this.#csiBuf + ch;
        this.#state = 'normal';
        this.#csiBuf = '';
        if (!this.#handleCsi(body)) {
          this.#trackCsiMove(body);
          out += `\x1b[${body}`;
        }
      } else if (code >= 0x20 && code <= 0x3f && this.#csiBuf.length < 48) {
        this.#csiBuf += ch;
      } else {
        // Malformed or oversized CSI: pass through untouched.
        out += `\x1b[${this.#csiBuf}${ch}`;
        this.#state = 'normal';
        this.#csiBuf = '';
      }
    }
    return out;
  }

  /** Flushes any trailing incomplete ESC/CSI bytes when the stream ends. */
  flush(): string {
    if (this.#state === 'esc') {
      this.#state = 'normal';
      return '\x1b';
    }
    if (this.#state === 'csi') {
      const rest = `\x1b[${this.#csiBuf}`;
      this.#state = 'normal';
      this.#csiBuf = '';
      return rest;
    }
    return '';
  }

  #handleCsi(body: string): boolean {
    if (body === '5n') {
      this.#respond('\x1b[0n');
      return true;
    }
    if (body === '6n') {
      this.#respond(`\x1b[${this.#cursorRow};${this.#cursorCol}R`);
      return true;
    }
    if (body === '18t') {
      this.#respond(`\x1b[8;${this.#rows};${this.#cols}t`);
      return true;
    }
    if (body === 'c' || body === '0c') {
      this.#respond('\x1b[?62;c');
      return true;
    }
    const decrqm = /^\?(\d+)\$p$/.exec(body);
    if (decrqm) {
      this.#respond(`\x1b[?${decrqm[1]};2$y`);
      return true;
    }
    return false;
  }

  #trackChar(ch: string): void {
    if (ch === '\n') {
      this.#cursorRow = Math.min(this.#rows, this.#cursorRow + 1);
    } else if (ch === '\r') {
      this.#cursorCol = 1;
    } else if (ch >= ' ') {
      if (this.#cursorCol < this.#cols) this.#cursorCol++;
    }
  }

  #trackCsiMove(body: string): void {
    const move = /^(\d*)(?:;(\d*))?[Hf]$/.exec(body);
    if (move) {
      this.#cursorRow = Math.min(this.#rows, Math.max(1, Number(move[1] || '1')));
      this.#cursorCol = Math.min(this.#cols, Math.max(1, Number(move[2] || '1')));
    }
  }
}

interface NativePtyUtilities {
  openpty(cols?: number, rows?: number): {masterFd: number; slaveFd: number; ttyName: string};
  resizePty?(fd: number, cols: number, rows: number): void;
}

function linkedMacUtilities(): NativePtyUtilities | null {
  try {
    const linked = (process as NodeJS.Process & {_linkedBinding?: (name: string) => unknown})._linkedBinding;
    const utilities = linked?.call(process, 'aux_macos_utilities_builtin') as Partial<NativePtyUtilities> | undefined;
    if (utilities && typeof utilities.openpty === 'function') return utilities as NativePtyUtilities;
  } catch {
    // Running outside packaged Aux or without the linked native utilities binding.
  }
  return null;
}

function signalNumber(signal: string | null): number | undefined {
  if (!signal) return undefined;
  const num = (osConstants.signals as Record<string, number>)[signal];
  return typeof num === 'number' && num > 0 ? num : undefined;
}

/** macOS `TIOCSCTTY` ioctl request (`_IO('t', 97)` = `0x20007461`). */
const DARWIN_TIOCSCTTY = 0x20007461;
/** Inline Perl trampoline used on macOS to establish a real controlling terminal (`setsid()` + `TIOCSCTTY`)
 * so `/dev/tty` tools (`ssh`, `sudo`, `gpg`, `git`, interactive TUIs) work cleanly under any launcher. */
const DARWIN_PTY_PERL = [
  'use POSIX ();',
  'my ($tty, @cmd) = @ARGV;',
  'my $attach = sub {',
  '  my $fd = POSIX::open($tty, POSIX::O_RDWR());',
  '  die "open $tty: $!\\n" unless defined $fd;',
  '  open(my $fh, "+<&=", $fd) or die "fdopen $tty: $!\\n";',
  `  my $ok = defined ioctl($fh, ${DARWIN_TIOCSCTTY}, 0);`,
  '  if (!$ok) { close($fh); return 0; }',
  '  POSIX::dup2($fd, 0); POSIX::dup2($fd, 1); POSIX::dup2($fd, 2);',
  '  POSIX::close($fd) if $fd > 2;',
  '  return 1;',
  '};',
  'my $sid = POSIX::setsid();',
  'if ($sid > 0 && $attach->()) { exec {$cmd[0]} @cmd; die "exec $cmd[0]: $!\\n"; }',
  'if ($sid <= 0 && $attach->()) { exec {$cmd[0]} @cmd; die "exec $cmd[0]: $!\\n"; }',
  'my $pid = fork();',
  'if (!defined $pid) { open(STDIN, "+<", $tty); open(STDOUT, ">&STDIN"); open(STDERR, ">&STDIN"); exec {$cmd[0]} @cmd; die "exec $cmd[0]: $!\\n"; }',
  'if ($pid == 0) { POSIX::setsid(); $attach->(); exec {$cmd[0]} @cmd; die "exec $cmd[0]: $!\\n"; }',
  'for my $sig (qw(INT TERM HUP)) { $SIG{$sig} = sub { kill $sig, -$pid; }; }',
  'waitpid($pid, 0);',
  'my $st = $?;',
  'if ($st & 127) { kill($st & 127, $$); exit(128 + ($st & 127)); }',
  'exit($st >> 8);',
].join(' ');
/** Shell wrapper invoked as `/bin/sh -c <script> aux-pty <ttyName> <file> ...args`: acquires a controlling
 * terminal via `setsid()` + `TIOCSCTTY` on macOS (falling back to plain slave open if `/usr/bin/perl` is absent). */
export const PTY_ATTACH_SCRIPT = process.platform === 'darwin'
  ? `if [ -x /usr/bin/perl ]; then exec /usr/bin/perl -e '${DARWIN_PTY_PERL}' -- "$@"; fi; exec 0<>"$1" 1>&0 2>&0; shift; exec "$@"`
  : 'exec 0<>"$1" 1>&0 2>&0; shift; exec "$@"';

/** `PtyModule` backed by Aux's linked native `openpty()`/`resizePty()` binding (`aux_macos_utilities_builtin`),
 * which works inside packaged `Aux.app` even when Node runs with `--no-addons` and `node-pty` is absent. */
export function createNativePtyModule(native: NativePtyUtilities, launch: Launcher = directLauncher): PtyModule {
  return {
    spawn(file, args, options) {
      const cols = Math.max(1, Math.min(65535, Math.trunc(options.cols || 80)));
      const rows = Math.max(1, Math.min(65535, Math.trunc(options.rows || 24)));
      const {masterFd, slaveFd, ttyName} = native.openpty(cols, rows);
      const dataListeners: Array<(data: string) => void> = [];
      const emitData = (text: string) => {
        for (const listener of dataListeners) listener(text);
      };
      let child: Launched;
      try {
        // The supervised launcher manages its own pipes. Establish a session + controlling terminal on the
        // slave device in the child and keep slaveFd open until exit so masterFd cannot see premature EOF.
        child = launch('/bin/sh', ['-c', PTY_ATTACH_SCRIPT, 'aux-pty', ttyName, file, ...args], {
          cwd: options.cwd,
          env: options.env,
          unconfined: options.unconfined ?? false,
          onStdout: chunk => emitData(chunk.toString('utf8')),
          onStderr: chunk => emitData(chunk.toString('utf8')),
        });
      } catch (error) {
        closeSync(slaveFd);
        closeSync(masterFd);
        throw error;
      }
      const reader = createReadStream('', {fd: masterFd, encoding: 'utf8', highWaterMark: 16_384});
      reader.on('data', emitData);
      reader.on('error', () => { /* A PTY can report EIO at EOF. */ });
      const drained = new Promise<void>(resolve => reader.once('close', resolve));
      const done = child.done.catch(() => ({exitCode: -1, signal: null})).then(async ({exitCode, signal}) => {
        closeSync(slaveFd);
        // A descendant can keep the terminal open after the command exits.
        const timer = setTimeout(() => reader.destroy(), 1000).unref();
        await drained;
        clearTimeout(timer);
        const sigNum = signalNumber(signal);
        return {exitCode: exitCode ?? 0, ...(sigNum !== undefined ? {signal: sigNum} : {})};
      });

      let writeQueue = Promise.resolve();
      const write = (data: string) => {
        if (reader.destroyed) return;
        const bytes = Buffer.from(String(data), 'utf8');
        writeQueue = writeQueue.then(() => new Promise<void>(resolve => {
          if (reader.destroyed) return resolve();
          let offset = 0;
          const next = () => {
            if (reader.destroyed || offset >= bytes.length) return resolve();
            fsWrite(masterFd, bytes, offset, bytes.length - offset, null, (err, written) => {
              if (err || !written) return resolve();
              offset += written;
              next();
            });
          };
          next();
        }));
      };

      return {
        pid: child.pid ?? 0,
        onData(listener) {
          dataListeners.push(listener);
        },
        onExit(listener) {
          void done.then(listener);
        },
        write,
        resize(nextCols, nextRows) {
          if (reader.destroyed || typeof native.resizePty !== 'function') return;
          const c = Math.max(1, Math.min(65535, Math.trunc(nextCols)));
          const r = Math.max(1, Math.min(65535, Math.trunc(nextRows)));
          try { native.resizePty(masterFd, c, r); } catch { /* PTY closed */ }
        },
        kill: signal => child.kill(signal ?? 'SIGTERM'),
      };
    },
  };
}

/** Where `node-pty` is: the daemon's own app bundle (`Aux Daemon.app`, inside the browser app's resources), found from its
 * executable in `Contents/MacOS` as `../Resources/native/node-pty`, never from the browser app. */
export const nodePtyManifest = (execPath: string = process.execPath): string => path.resolve(path.dirname(execPath), '../Resources/native/node-pty/package.json');

/** Whether this daemon bundle can allocate a PTY for `bash` with `tty: true` (via linked `openpty` or bundled `node-pty`). */
export const ptyAvailable = ({execPath = process.execPath, platform = process.platform, arch = process.arch, native}: {execPath?: string; platform?: string; arch?: string; native?: NativePtyUtilities | null} = {}): boolean => {
  if (platform !== 'darwin' || arch !== 'arm64') return false;
  const builtin = native !== undefined ? native : (execPath === process.execPath ? linkedMacUtilities() : null);
  return typeof builtin?.openpty === 'function' || existsSync(nodePtyManifest(execPath));
};

/** Native PTY module: prefers Aux's linked `aux_macos_utilities_builtin` (`openpty`/`resizePty`, works under `--no-addons`),
 * falling back to `node-pty` from the daemon bundle's resources. */
export function loadPty({execPath = process.execPath, platform = process.platform, arch = process.arch, native, launcher}: {execPath?: string; platform?: string; arch?: string; native?: NativePtyUtilities | null; launcher?: Launcher} = {}): PtyModule {
  if (platform !== 'darwin' || arch !== 'arm64') throw unavailable('unsupported native embedded target.');
  const builtin = native !== undefined ? native : (execPath === process.execPath ? linkedMacUtilities() : null);
  if (typeof builtin?.openpty === 'function') return createNativePtyModule(builtin, launcher);
  const manifest = nodePtyManifest(execPath), root = path.dirname(manifest);
  try {
    return createRequire(manifest)(root) as PtyModule;
  } catch (error) {
    throw unavailable(`node-pty could not be loaded (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** Starts the prepared command on a terminal, as the leader of its own process group. */
export function startTerminal(pty: PtyModule, {file, args, env, unconfined}: {file: string; args: string[]; env: Record<string, string>; unconfined?: boolean}, cwd: string, onData: (chunk: Buffer) => void,
  {cols = 80, rows = 24}: {cols?: number; rows?: number} = {}): Terminal {
  let child: ReturnType<PtyModule['spawn']>;
  try {
    child = pty.spawn(file, args, {name: 'xterm-256color', cols, rows, cwd, env: {...env, PWD: cwd, ...TERMINAL_ENV}, ...unconfined ? {unconfined} : {}});
  } catch (error) {
    throw unavailable(error instanceof Error ? error.message : String(error));
  }
  const responder = new PtyQueryResponder(reply => {
    try { child.write(reply); } catch { /* PTY closed */ }
  }, {cols, rows});
  child.onData(data => {
    const cleaned = responder.feed(data);
    if (cleaned) onData(Buffer.from(cleaned));
  });
  const done = new Promise<{exitCode: number | null; signal: string | null}>(resolve => child.onExit(({exitCode, signal}) => {
    const tail = responder.flush();
    if (tail) onData(Buffer.from(tail));
    resolve({exitCode: signal ? null : exitCode, signal: signal ? signalName(signal) : null});
  }));
  return {
    done, pid: child.pid,
    kill(signal) {
      // Never `-0`: that would be the daemon's own process group.
      if (!(child.pid > 0)) return void child.kill(signal);
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is gone.
      }
    },
    write: data => child.write(data),
    resize: (columns, lines) => {
      responder.resize(columns, lines);
      child.resize(columns, lines);
    },
  };
}
const signalName = (number: number) => ({2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM', 1: 'SIGHUP'} as Record<number, string>)[number] ?? `SIG${number}`;
