import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { openVerifiedReleaseArtifact, verifyReleaseArtifact } from '../../scripts/release/pq-manifest.mjs';
import { cliReleaseNumber, PRODUCTION_INPUTS, releaseRegistry } from '../../scripts/release/pq-release-inputs.mjs';
import { effectiveReleaseFloor, parseInstalledReleaseRoots, recordAcceptedReleaseFloor, verifyReleaseWithInstalledRoots } from '../../scripts/release/pq-release-trust.mjs';

const CHUNK_SIZE = 64 * 1024;
const BUNDLE_LIMIT = 70 * 1024;
const preparations = new WeakSet();

/** Match the payload choices in install.sh: Node runs aux.mjs anywhere; only the single-file binary is per platform. */
export function portableCliArtifactName(platform, arch, runtime) {
  if (runtime === 'node') return 'aux.mjs';
  if (runtime === 'sea' && platform === 'linux' && (arch === 'x64' || arch === 'arm64')) return `aux-linux-${arch}`;
  throw new Error(`There is no portable CLI binary for ${platform}-${arch}`);
}

/** `aux update` exits with this (EX_DATAERR) only when it refuses the release itself: a signature or root it doesn't
 * trust, bytes that don't match the signature, or a release older than this one. install.sh stops on it; any other
 * failure keeps the installed CLI and lets the install finish. */
export const RELEASE_REFUSED_EXIT = 65;
export class ReleaseRefusedError extends Error {}
const refusing = async work => {
  try { return await work(); } catch (error) { throw new ReleaseRefusedError(error.message, { cause: error }); }
};

/** The release roots this CLI pins: built in from scripts/release/pq-release-roots.json, never downloaded. */
export const installedCliRoots = () => parseInstalledReleaseRoots(releaseRegistry(PRODUCTION_INPUTS, 'cli'));

/** The portable CLI's release floor: one JSON record per line, appended while `lock` holds. The file is this user's, like
 * the CLI beside it: it stops a server or network from offering an older signed CLI, not code already running as this user. */
export function cliFloorStore(file, lock) {
  const readBytes = () => readFile(file).catch(error => error.code === 'ENOENT' ? Buffer.alloc(0) : Promise.reject(error));
  // Only newline-terminated records count: a last line without one is an append that never completed.
  const complete = bytes => bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
  const parse = bytes => complete(bytes).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const readAll = async () => parse(await readBytes());
  const appendIfCurrent = (record, check) => lock(async () => {
    const bytes = await readBytes();
    check(parse(bytes));
    const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const length = complete(bytes).length;
      if (length < bytes.length) await handle.truncate(length);
      await handle.write(`${JSON.stringify(record)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
  return { readAll, appendIfCurrent };
}

async function download(url, { limit, file, fetchImpl }) {
  // One anonymous ID per payload transfer, as install.sh sends.
  const headers = file ? { 'Aux-Download-Attempt': randomBytes(16).toString('hex') } : {};
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(file ? 600_000 : 20_000) });
  if (!response.ok) throw new Error(`could not download ${url} (${response.status})`);
  const tooLarge = () => new ReleaseRefusedError(`${url} is larger than its signed size`);
  if (Number(response.headers.get('content-length') ?? 0) > limit) throw tooLarge();
  let received = 0;
  const bounded = Readable.fromWeb(response.body).map(chunk => {
    received += chunk.length;
    if (received > limit) throw tooLarge();
    return chunk;
  });
  if (!file) return Buffer.concat(await bounded.toArray());
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    for await (const chunk of bounded) await handle.write(chunk);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Update the installed portable CLI at `target` (this aux.mjs, or the Linux binary) from `base`. The small signed bundle
 * comes first: only a release newer than `version` is downloaded. Its bytes must match the bundle, `check(file, version)`
 * must run the new copy, and the floor is recorded before the verified copy is renamed over `target`. Anything less leaves
 * the installed CLI as it was. */
export async function updatePortableCli({ base, target, version, runtime, floorStore, check,
  installedRoots = installedCliRoots(), fetchImpl = fetch }) {
  const name = portableCliArtifactName(process.platform, process.arch, runtime);
  const bundle = await download(`${base}/${name}.aux-pq`, { limit: BUNDLE_LIMIT, fetchImpl });
  const records = await floorStore.readAll();
  effectiveReleaseFloor(installedRoots, records); // A bad floor file is this machine's problem, not a refused release.
  const { manifest } = await refusing(() => verifyReleaseWithInstalledRoots(bundle, installedRoots, { readAll: async () => records }));
  const current = cliReleaseNumber(version);
  if (manifest.sequence < current) {
    throw new ReleaseRefusedError(`Release rollback: ${base} offers ${manifest.version}, older than this ${version}`);
  }
  if (manifest.sequence === current) return { from: version, to: version, updated: false };
  const artifact = manifest.artifacts.find(entry => entry.name === name);
  if (!artifact) throw new ReleaseRefusedError(`The signed release has no ${name}`);
  const directory = await mkdtemp(join(dirname(target), '.aux-update-'));
  try {
    const artifactPath = join(directory, name);
    await download(`${base}/${name}`, { limit: artifact.size, file: artifactPath, fetchImpl });
    const prepared = await preparePortableCliUpdate({ bundle, installedRoots, floorStore, artifactPath,
      stageParent: join(directory, 'stage'), runtime });
    await chmod(prepared.stagedPath, runtime === 'sea' ? 0o755 : 0o644);
    await check(prepared.stagedPath, manifest.version);
    await recordPreparedPortableCliFloor(prepared, floorStore);
    await rename(prepared.stagedPath, target);
    return { from: version, to: manifest.version, updated: true };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Verify a signed CLI payload and copy its verified descriptor into a new private staging directory. */
export async function preparePortableCliUpdate({
  bundle, installedRoots, floorStore,
  artifactPath, stageParent, runtime = 'node',
}) {
  const name = portableCliArtifactName(process.platform, process.arch, runtime);
  if (basename(artifactPath) !== name) throw new Error('Wrong portable CLI artifact name');
  const decision = await verifyReleaseWithInstalledRoots(bundle, installedRoots, floorStore);
  if (decision.manifest.kind !== 'cli') throw new Error('Wrong portable CLI trust target');
  const manifest = decision.manifest;
  const source = await refusing(() => openVerifiedReleaseArtifact(manifest, name, artifactPath));
  let directory;
  try {
    await mkdir(stageParent, { recursive: true, mode: 0o700 });
    const parent = await lstat(stageParent);
    if (!parent.isDirectory() || (parent.mode & 0o077) ||
        (process.getuid?.() !== undefined && parent.uid !== process.getuid())) {
      throw new Error('Portable CLI staging parent is not private');
    }
    directory = await mkdtemp(join(stageParent, '.aux-pq-update-'));
    await chmod(directory, 0o700);
    const stagedPath = join(directory, name);
    const target = await open(stagedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
      let position = 0;
      for (;;) {
        const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        let written = 0;
        while (written < bytesRead) {
          const result = await target.write(chunk, written, bytesRead - written, position + written);
          if (result.bytesWritten === 0) throw new Error('Could not stage portable CLI');
          written += result.bytesWritten;
        }
        position += bytesRead;
      }
      await target.sync();
    } finally {
      await target.close();
    }
    await verifyReleaseArtifact(manifest, name, stagedPath);
    const prepared = Object.freeze({decision, manifest, artifactName: name, stagedPath, stagingDirectory: directory});
    preparations.add(prepared);
    return prepared;
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    await source.close();
  }
}

/** Recheck the staged bytes and record the accepted floor; `updatePortableCli` then renames them into place. */
export async function recordPreparedPortableCliFloor(prepared, floorStore) {
  if (!preparations.has(prepared)) throw new Error('Portable CLI update was not prepared');
  await verifyReleaseArtifact(prepared.manifest, prepared.artifactName, prepared.stagedPath);
  return recordAcceptedReleaseFloor(floorStore, prepared.decision);
}
