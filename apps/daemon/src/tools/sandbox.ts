import {realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SandboxPolicy {
  writable: readonly string[];
  readable?: readonly string[];
  denied?: readonly string[];
  /** Folders whose files Aux later loads as instructions (the permission's `guardedPaths`: the account's skills). Nothing
   * is written there but under a writable root inside the folder, which is a grant the person gave. */
  guarded?: readonly string[];
  network?: boolean;
  /** The command's temporary folder (default the system's for this user). */
  tmpDir?: string;
  wholeMac?: boolean;
  /** The person's secrets, which the whole-Mac read leaves closed (default: `secretPaths` of this user's home): a secret a
   * root of the chat already covers stays open, as before. A command that needed one is offered a run outside the sandbox
   * (tools/shell.ts `escalate`). */
  secrets?: readonly string[];
  /** The toolchains' download and build caches, writable whenever the chat writes at all (default: `toolCaches`). */
  caches?: readonly string[];
}

/** The person's own secrets a command outside Full access does not read without their yes: private keys, the Keychains,
 * cloud and CLI tokens, browser profiles, Mail and Messages. */
export function secretPaths(home: string): string[] {
  const at = (...parts: string[]) => path.join(home, ...parts);
  return [at('.ssh'), at('.gnupg'), at('Library', 'Keychains'), at('.aws'), at('.azure'), at('.config', 'gcloud'), at('.kube'), at('.docker', 'config.json'),
    at('.netrc'), at('.git-credentials'), at('.npmrc'), at('.pypirc'), at('.config', 'gh', 'hosts.yml'), at('.config', 'op'), at('.password-store'),
    at('Library', 'Application Support', 'Google', 'Chrome'), at('Library', 'Application Support', 'Firefox'), at('Library', 'Application Support', 'Arc'),
    at('Library', 'Application Support', 'BraveSoftware'), at('Library', 'Application Support', 'Microsoft Edge'), at('Library', 'Safari'),
    at('Library', 'Cookies'), at('Library', 'Messages'), at('Library', 'Mail'), at('Library', 'Group Containers', '2BUA8C4S2C.com.1password')];
}

/** Where package managers and build tools keep what they download and build, so `npm install`, `cargo build`, `pip`,
 * `gradle`, `swift build` and Xcode work in a chat that writes. Caches only: never a folder of programs on the PATH. */
export function toolCaches(home: string): string[] {
  const at = (...parts: string[]) => path.join(home, ...parts);
  return [at('.cache'), at('.npm'), at('.node-gyp'), at('.pnpm-store'), at('Library', 'pnpm', 'store'), at('.yarn', 'berry', 'cache'), at('.bun', 'install', 'cache'),
    at('.cargo', 'registry'), at('.cargo', 'git'), at('.gradle', 'caches'), at('.gradle', 'wrapper'), at('.m2', 'repository'), at('go', 'pkg', 'mod'),
    at('.deno'), at('.cocoapods'), at('Library', 'Developer', 'Xcode', 'DerivedData'), at('Library', 'org.swift.swiftpm'), at('.swiftpm')];
}

/** A path as the sandbox sees it: its real path (`/var` is `/private/var`), or its nearest existing parent's. */
export function realPath(file: string): string {
  const resolved = path.resolve(file);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

/** Roots without duplicates: a root inside another is dropped. */
export function dedupeRoots(roots: readonly string[]): string[] {
  const resolved = [...new Set(roots.map(realPath))].sort((a, b) => a.length - b.length);
  return resolved.filter((root, index) => !resolved.slice(0, index).some(outer => root === outer || root.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep)));
}
const ancestors = (file: string) => {
  const found: string[] = [];
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    found.push(at);
    if (at === path.dirname(at)) return found;
  }
};

/** The file operations the policy allows by name: reads (the base, and a root's executables) and writes (the base's devices). */
const NAMED_READS = 'file-read-metadata file-map-executable file-ioctl', NAMED_WRITES = 'file-write-data';

const BASE = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow user-preference-read)
(allow file-read-metadata)
(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/private/etc") (subpath "/opt/homebrew") (subpath "/private/var/db/timezone")
  (literal "/") (literal "/etc") (literal "/private") (literal "/var") (literal "/tmp") (literal "/dev"))
(allow file-map-executable (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew"))
(allow file-read* file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))
(allow pseudo-tty)
(allow file-read* file-write* (subpath (param "TMP_DIR")) (subpath (param "CACHE_DIR")))
(allow ipc-posix-shm ipc-posix-sem)
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger") (global-name "com.apple.logd")
  (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.system.notification_center") (global-name "com.apple.SecurityServer")
  (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.CoreServices.coreservicesd") (global-name "com.apple.FSEvents"))
`;

/** The policy text and its parameters (pass each as `-D KEY=VALUE` to `sandbox-exec`). */
export function sandboxProfile({writable, readable = [], denied = [], guarded = [], network = false, tmpDir = os.tmpdir(), wholeMac = true, secrets = secretPaths(os.homedir()), caches = toolCaches(os.homedir())}: SandboxPolicy): {profile: string; params: Record<string, string>} {
  const params: Record<string, string> = {TMP_DIR: realPath(tmpDir), CACHE_DIR: realPath(path.join(os.homedir(), 'Library', 'Caches'))};
  const rules: string[] = [];
  const param = (prefix: string, value: string) => {
    const key = `${prefix}_${Object.keys(params).filter(name => name.startsWith(`${prefix}_`)).length}`;
    params[key] = value;
    return `(param "${key}")`;
  };
  // Denials come last and name each operation, so they win over any allow before them: a denied path is not read,
  // written, stat'ed or listed.
  const denials = () => {
    for (const file of dedupeRoots(denied)) {
      rules.push(`(deny file-read* file-write* ${NAMED_READS} ${NAMED_WRITES} (subpath ${param('DENY', file)}))`);
      for (const parent of ancestors(file)) rules.push(`(deny file-write-unlink (literal ${param('ANCESTOR', parent)}))`);
    }
  };
  const within = (outer: string, inner: string) => inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
  const writeRoots = dedupeRoots(writable), readRoots = dedupeRoots(wholeMac ? ['/', ...readable] : readable).filter(root => !writeRoots.some(outer => root === outer || root.startsWith(outer + path.sep)));
  for (const root of writeRoots) rules.push(`(allow file-read* file-write* file-map-executable (subpath ${param('WRITE', root)}))`);
  for (const root of readRoots) rules.push(`(allow file-read* file-map-executable (subpath ${param('READ', root)}))`);
  if (writeRoots.length) for (const root of dedupeRoots(caches)) rules.push(`(allow file-read* file-write* (subpath ${param('CACHE', root)}))`);
  // The person's secrets close after the whole-Mac read; one a root of the chat covers (its folder is the home folder, say)
  // stays open, and a root granted inside one opens it again.
  const covered = (file: string) => [...writable, ...readable].map(realPath).some(root => root === realPath(file) || within(root, realPath(file)));
  for (const file of wholeMac ? dedupeRoots(secrets).filter(file => !covered(file)) : []) {
    rules.push(`(deny file-read* file-write* ${NAMED_WRITES} (subpath ${param('SECRET', file)}))`);
    const granted = (roots: readonly string[]) => [...new Set(roots.map(realPath))].filter(root => root === realPath(file) || within(realPath(file), root));
    for (const root of granted(writable)) rules.push(`(allow file-read* file-write* ${NAMED_WRITES} file-map-executable (subpath ${param('GRANT', root)}))`);
    for (const root of granted(readable).filter(root => !granted(writable).includes(root))) rules.push(`(allow file-read* file-map-executable (subpath ${param('GRANT', root)}))`);
  }
  rules.push(network ? '(allow network*)\n(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd"))'
    : '(allow network-outbound (literal "/private/var/run/syslog"))');
  // A guarded folder under a writable root (the skills folder, when the chat works in the account's folder) is closed to
  // writes again, and the roots inside it opened after: the file tools' own rule (engine/permissions.ts `hasPermission`).
  for (const folder of dedupeRoots(guarded)) {
    rules.push(`(deny file-write* ${NAMED_WRITES} (subpath ${param('GUARD', folder)}))`);
    for (const root of [...new Set(writable.map(realPath))].filter(root => within(folder, root))) rules.push(`(allow file-read* file-write* ${NAMED_WRITES} file-map-executable (subpath ${param('GRANT', root)}))`);
  }
  denials();
  return {profile: BASE + rules.join('\n') + '\n', params};
}

/** The command line that runs `file` under the policy. */
export function sandboxedCommand(file: string, args: readonly string[], policy: SandboxPolicy): {file: string; args: string[]} {
  const {profile, params} = sandboxProfile(policy);
  return {file: '/usr/bin/sandbox-exec', args: ['-p', profile, ...Object.entries(params).flatMap(([key, value]) => ['-D', `${key}=${value}`]), file, ...args]};
}
