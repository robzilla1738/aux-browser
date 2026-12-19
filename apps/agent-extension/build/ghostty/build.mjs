// The terminal uses publisher source and small Aux patches. Build the pair together and
// verify the expected WASM and TypeScript tree before handing either to Vite.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {mainCheckout} from '../../../../scripts/lib/repo-root.mjs';

const run = promisify(execFile);
// Applied in order: the cell's background marker, then the line height the terminal's settings choose.
const PATCHES = ['background-alpha.patch', 'line-height.patch'].map(name => fileURLToPath(new URL('./' + name, import.meta.url)));
// Content-addressed and verified wherever it is read, so every worktree shares its main checkout's build instead of
// downloading and compiling its own (a fresh worktree's first extension build or frames test did, for minutes).
const ROOT = path.join(mainCheckout(), 'out', 'ghostty-web');
const WEB_REVISION = 'e91e38a9ceb13c566ddfa15185a9393849f712a9';
const VT_REVISION = 'f9194f93deeec82670771fc3909132b37356b155';
const WEB = {
  revision: WEB_REVISION,
  url: 'https://codeload.github.com/anomalyco/ghostty-web/tar.gz/' + WEB_REVISION,
  sha256: '92009cf6c026f738765c5f04173707a4efc74de14fb20432bb55e3619d3c8cb2',
  licenseSha256: '5eccd0eeca906db6d661b64dd05e1d4a4b2e49d37d43bbcfd2c8cce4d7832920',
};
const VT = {
  revision: VT_REVISION,
  url: 'https://codeload.github.com/ghostty-org/ghostty/tar.gz/' + VT_REVISION,
  sha256: 'a29b52d22ea2f611ba56cda2efe97537dd08939b68ba7a4580eceb590f088c91',
  licenseSha256: '386211873e5b7a02f663ae4d7adf96285999f91608f8f9f31fecfd0f4095e6f1',
};
const ZIG = {
  version: '0.15.2',
  host: 'x86_64-macos',
  url: 'https://ziglang.org/download/0.15.2/zig-x86_64-macos-0.15.2.tar.xz',
  sha256: '375b6909fc1495d16fc2c7db9538f707456bfc3373b14ee83fdd3e22b3d43f7f',
};
// Zig checks these identities against the publisher's build.zig.zon.
const VT_PACKAGES = [
  {
    id: 'uucode-0.2.0-ZZjBPqZVVABQepOqZHR7vV_NcaN-wats0IB6o-Exj6m9',
    sha256: 'd0abee0f4f8bd6eae3c051777e16e7c42d8964aaaa015591c4e565703f465f95',
  },
  {
    id: 'z2d-0.10.0-j5P_Hu-6FgBsZNgwphIqh17jDnj8_yPtD8yzjO6PpHRQ',
    sha256: '69f21da2efd5ee0937fe55c4d09e48afc4fb2f91a01ef167c8c275ae046797f7',
  },
];
const BUILD = ['-Demit-lib-vt=true', '-Dtarget=wasm32-freestanding', '-Doptimize=ReleaseSmall'];
const OUTPUT = {
  wasmSha256: '900677c33f4ad19f45cbebf19b7aa18f4d4c223ef5ce466b7c3c6f7d7432e752',
  sourceSha256: 'f099a0199a704eb66ab9b6853b3f66a023d3497d8e6584ad81e48dd8a640ed5c',
};
const sha256 = data => createHash('sha256').update(data).digest('hex');

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

async function checked(file, expected) {
  try {
    return await hashFile(file) === expected;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function sourceDigest(folder) {
  const hash = createHash('sha256');
  const entries = await readdir(folder, {recursive: true, withFileTypes: true});
  if (entries.some(entry => !entry.isDirectory() && !entry.isFile())) throw new Error('Ghostty source contains a non-file entry');
  const files = entries.filter(entry => entry.isFile()).map(entry => path.relative(folder, path.join(entry.parentPath, entry.name))).sort();
  for (const relative of files) {
    hash.update(relative).update('\0').update(await readFile(path.join(folder, relative))).update('\0');
  }
  return hash.digest('hex');
}

async function verified(folder) {
  const [wasm, source] = await Promise.all([
    checked(path.join(folder, 'ghostty-vt.wasm'), OUTPUT.wasmSha256),
    sourceDigest(path.join(folder, 'lib')).catch(error => ['ENOENT', 'ENOTDIR'].includes(error.code) ? undefined : Promise.reject(error)),
  ]);
  return wasm && source === OUTPUT.sourceSha256;
}

async function archive(pin, staging) {
  const downloads = path.join(ROOT, 'archives');
  const saved = path.join(downloads, pin.sha256);
  if (await checked(saved, pin.sha256)) return saved;
  await mkdir(downloads, {recursive: true});
  const temporary = path.join(staging, pin.sha256);
  // A slow compiler download can take minutes. Only time out a stalled transfer.
  const controller = new AbortController();
  const idle = setTimeout(() => controller.abort(new Error('Download stalled for ' + pin.url)), 120_000);
  try {
    const response = await fetch(pin.url, {signal: controller.signal});
    if (!response.ok || !response.body) throw new Error('Could not download Ghostty input ' + pin.url + ' (' + response.status + ')');
    idle.refresh();
    await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
      for await (const chunk of chunks) {
        idle.refresh();
        yield chunk;
      }
    }, createWriteStream(temporary, {flags: 'wx'}));
  } finally {
    clearTimeout(idle);
  }
  if (!await checked(temporary, pin.sha256)) throw new Error('Publisher checksum changed for ' + pin.url);
  await rename(temporary, saved);
  return saved;
}

async function extract(file, output) {
  await mkdir(output, {recursive: true});
  await run('tar', ['-xf', file, '--strip-components', '1', '-C', output]);
}

async function sources(staging) {
  const web = path.join(staging, 'web');
  const vt = path.join(web, 'ghostty');
  const [webArchive, vtArchive] = await Promise.allSettled([archive(WEB, staging), archive(VT, staging)]);
  if (webArchive.status === 'rejected') throw webArchive.reason;
  if (vtArchive.status === 'rejected') throw vtArchive.reason;
  await extract(webArchive.value, web);
  await extract(vtArchive.value, vt);
  const [webLicense, vtLicense] = await Promise.all([
    checked(path.join(web, 'LICENSE'), WEB.licenseSha256),
    checked(path.join(vt, 'LICENSE'), VT.licenseSha256),
  ]);
  if (!webLicense || !vtLicense) throw new Error('Ghostty source notices changed');
  // Isolate both extracted trees from the surrounding Aux checkout. Ghostty's build
  // inspects its own Git state when deriving its version.
  for (const cwd of [web, vt]) await run('git', ['init', '-q'], {cwd});
  await run('git', ['apply', path.join(web, 'patches', 'ghostty-wasm-api.patch')], {cwd: vt});
  await run('git', ['apply', path.join(import.meta.dirname, 'vt-only.patch')], {cwd: vt});
  for (const patch of PATCHES) await run('git', ['apply', patch], {cwd: web});
  if (await sourceDigest(path.join(web, 'lib')) !== OUTPUT.sourceSha256) throw new Error('Patched Ghostty Web source does not match its pin');
  return {web, vt};
}

async function compiler(staging) {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
    throw new Error('The pinned Ghostty VT compiler runs on macOS. Provide a verified build from a supported Mac in ' + ROOT);
  }
  // Zig 0.15.2 cannot link its arm64 build runner with the current macOS SDK.
  // The publisher’s x86_64 compiler uses the SDK’s retained x86_64 stubs.
  if (process.arch === 'arm64') await run('/usr/bin/arch', ['-x86_64', '/usr/bin/true']).catch(() => {
    throw new Error('The pinned x86_64 Zig 0.15.2 compiler requires Rosetta to build Ghostty VT on Apple silicon');
  });
  const folder = path.join(staging, 'zig');
  await extract(await archive(ZIG, staging), folder);
  const bin = path.join(folder, 'zig');
  const zig = args => process.arch === 'arm64' ? ['/usr/bin/arch', ['-x86_64', bin, ...args]] : [bin, args];
  const [command, args] = zig(['version']);
  if ((await run(command, args)).stdout.trim() !== ZIG.version) throw new Error('Ghostty VT compiler version mismatch');
  return zig;
}

async function publish(result, directory, staging) {
  try {
    await rename(result, directory);
    return;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
  if (await verified(directory)) return;
  // Only generated files live at this content address. Replace an interrupted or damaged build
  // after proving that the complete replacement is valid.
  await rename(directory, path.join(staging, 'invalid-cache')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  try {
    await rename(result, directory);
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !await verified(directory)) throw error;
  }
}

async function build(directory) {
  await mkdir(ROOT, {recursive: true});
  const staging = await mkdtemp(path.join(ROOT, '.build-'));
  try {
    const packages = VT_PACKAGES.map(({id, sha256}) =>
      archive({url: 'https://deps.files.ghostty.org/' + id + '.tar.gz', sha256}, staging));
    const inputs = await Promise.allSettled([sources(staging), compiler(staging), ...packages]);
    for (const input of inputs) if (input.status === 'rejected') throw input.reason;
    const [{web, vt}, zig, ...files] = inputs.map(input => input.value);
    const cache = ['--global-cache-dir', path.join(staging, 'zig-cache')];
    for (const [i, {id}] of VT_PACKAGES.entries()) {
      // Zig infers the compression format from the local filename.
      const local = path.join(staging, id + '.tar.gz');
      await cp(files[i], local);
      const [command, args] = zig(['fetch', ...cache, local]);
      const {stdout} = await run(command, args, {cwd: vt});
      if (stdout.trim() !== id) throw new Error('Ghostty package mismatch for ' + id);
    }
    // The unused host frame generator otherwise downloads zlib during configuration.
    const [command, args] = zig(['build', '-j2', '-fsys=zlib', ...cache, ...BUILD]);
    await run(command, args, {cwd: vt, timeout: 600_000, maxBuffer: 4 * 1024 * 1024});
    const result = path.join(staging, 'result');
    await mkdir(result);
    await Promise.all([
      cp(path.join(web, 'lib'), path.join(result, 'lib'), {recursive: true}),
      cp(path.join(vt, 'zig-out', 'bin', 'ghostty-vt.wasm'), path.join(result, 'ghostty-vt.wasm')),
    ]);
    if (!await verified(result)) {
      const actual = await hashFile(path.join(result, 'ghostty-vt.wasm'));
      throw new Error('Ghostty VT build did not reproduce the pinned outputs (WASM SHA-256 ' + actual + ')');
    }
    await publish(result, directory, staging);
  } finally {
    await rm(staging, {recursive: true, force: true});
  }
}

export async function prepareGhostty() {
  const {dependencies} = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  if (dependencies['ghostty-web'] !== WEB.url) throw new Error('Ghostty Web source pin must match the extension package dependency');
  const receipt = {
    format: 'aux.ghostty-web.v1',
    web: WEB,
    vt: VT,
    compiler: ZIG,
    options: BUILD,
    patchSha256: await Promise.all(PATCHES.map(hashFile)),
    output: OUTPUT,
  };
  const source = JSON.stringify(receipt, null, 2) + '\n';
  const directory = path.join(ROOT, sha256(source));
  if (!await verified(directory)) {
    console.log('Building pinned Ghostty VT ' + VT_REVISION + ' with Zig ' + ZIG.version);
    await build(directory);
  }
  return {directory, receipt, source};
}

export function ghostty() {
  let asset;
  return {
    name: 'aux-ghostty',
    async config() {
      asset = await prepareGhostty();
      return {
        resolve: {alias: [
          {find: /^ghostty-web\/ghostty-vt\.wasm(?=\?|$)/, replacement: path.join(asset.directory, 'ghostty-vt.wasm')},
          {find: /^ghostty-web$/, replacement: path.join(asset.directory, 'lib', 'index.ts')},
        ]},
        server: {fs: {allow: [path.resolve(import.meta.dirname, '../..'), asset.directory]}},
      };
    },
    generateBundle(_options, bundle) {
      const wasm = Object.values(bundle).filter(entry => entry.type === 'asset' && /\/ghostty-vt-[^/]+\.wasm$/.test(entry.fileName));
      if (wasm.length !== 1 || sha256(wasm[0].source) !== OUTPUT.wasmSha256) this.error('Extension did not bundle the pinned Ghostty VT binary');
      this.emitFile({type: 'asset', fileName: 'aux/ghostty-inputs.json', source: asset.source});
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifact = await prepareGhostty();
  await writeFile(path.join(artifact.directory, 'inputs.json'), artifact.source);
  console.log(artifact.directory);
}
