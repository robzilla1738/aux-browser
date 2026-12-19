// Deterministic, short Unix control socket paths for OpenSSH ControlMaster.
// macOS caps sockaddr_un.sun_path at 104 bytes (including NUL), and OpenSSH appends a
// `.XXXXXXXXXXXXXXXX` suffix when binding and renaming its mux socket, so keeping the
// ControlPath <= 80 bytes guarantees every path OpenSSH touches stays <= 97 bytes (< 100).
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, unlinkSync} from 'node:fs';
import path from 'node:path';

export const MAX_UNIX_SUN_PATH_BYTES = 100;
/** OpenSSH appends up to 17 bytes (`.` + 16 random chars) during ControlMaster bind/rename. */
export const OPENSSH_TMP_SUFFIX_BYTES = 17;
export const MAX_SSH_CONTROL_PATH_BYTES = 80;

function ensureOwnerDirectory(dir: string): void {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  try {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
      throw new Error(`Refusing unsafe SSH socket directory: ${dir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(dir, {mode: 0o700, recursive: true});
    const created = lstatSync(dir);
    if (created.isSymbolicLink() || !created.isDirectory() || (uid !== undefined && created.uid !== uid)) {
      throw new Error(`Refusing unsafe SSH socket directory: ${dir}`);
    }
  }
}

export function defaultSshSocketDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join('/tmp', `aux-ssh-${uid}`);
}

/** Builds a safe, deterministic ControlPath strictly <= MAX_SSH_CONTROL_PATH_BYTES (80 bytes). */
export function controlSocketPath(hostKey: string, preferredDir?: string): string {
  const digest = createHash('sha256').update(hostKey).digest('hex').slice(0, 16);
  const fileName = `c-${digest}.sock`;
  const candidateDir = preferredDir && Buffer.byteLength(path.join(preferredDir, fileName)) <= MAX_SSH_CONTROL_PATH_BYTES
    ? preferredDir
    : defaultSshSocketDir();
  ensureOwnerDirectory(candidateDir);
  const socketPath = path.join(candidateDir, fileName);
  const byteLength = Buffer.byteLength(socketPath);
  if (byteLength > MAX_SSH_CONTROL_PATH_BYTES || byteLength + OPENSSH_TMP_SUFFIX_BYTES > MAX_UNIX_SUN_PATH_BYTES) {
    throw new Error(`SSH control socket path exceeds safe macOS sun_path limit (${byteLength} bytes): ${socketPath}`);
  }
  return socketPath;
}

/** Best-effort removal of a stale control socket file without touching directories or non-sockets. */
export function cleanupSocketFile(socketPath: string): void {
  try {
    const info = lstatSync(socketPath);
    if (info.isSocket() || info.isFile()) unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
