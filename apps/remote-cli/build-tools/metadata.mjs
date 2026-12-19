import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {VERSION} from '../aux.mjs';
import lock from './package-lock.json' with {type: 'json'};

const [arch, folder, manifest, runtimeVersion, runtimeSha] = process.argv.slice(2);
assert.ok(['x64', 'arm64'].includes(arch) && folder && manifest);
assert.match(runtimeVersion, /^\d+\.\d+\.\d+$/);
assert.match(runtimeSha, /^[a-f0-9]{64}$/);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const write = (name, value) => writeFileSync(join(folder, name), JSON.stringify(value, null, 2) + '\n');
const toolNames = ['esbuild', `@esbuild/linux-${arch}`, 'postject', 'commander'];
const tools = toolNames.map(name => {
  const info = lock.packages[`node_modules/${name}`];
  assert.match(info.integrity, /^sha512-/);
  const sha = Buffer.from(info.integrity.slice(7), 'base64').toString('hex');
  assert.equal(sha.length, 128);
  return {
    type: 'application', name, version: info.version,
    licenses: [{license: {id: info.license}}],
    externalReferences: [{type: 'distribution', url: info.resolved, hashes: [{alg: 'SHA-512', content: sha}]}],
  };
});
const nodeArchive = `node-v${runtimeVersion}-linux-${arch}.tar.xz`;
const node = {
  'bom-ref': 'node-runtime', type: 'application', name: 'Node.js', version: runtimeVersion,
  externalReferences: [{
    type: 'distribution', url: `https://nodejs.org/dist/v${runtimeVersion}/${nodeArchive}`,
    hashes: [{alg: 'SHA-256', content: runtimeSha}],
  }],
};
const binary = `aux-linux-${arch}`;
write('sbom.cdx.json', {
  bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
  metadata: {
    component: {
      'bom-ref': 'aux-cli', type: 'application', name: binary, version: VERSION,
      hashes: [{alg: 'SHA-256', content: digest(join(folder, binary))}],
      licenses: [{license: {id: 'Apache-2.0'}}],
    },
    tools: {components: tools},
  },
  components: [node],
  dependencies: [{ref: 'aux-cli', dependsOn: ['node-runtime']}, {ref: 'node-runtime', dependsOn: []}],
});

const sources = new Set(JSON.parse(readFileSync(manifest, 'utf8')));
for (const filename of [
  'build-sea.sh', 'install.sh', 'build-tools/package.json', 'build-tools/package-lock.json',
  'build-tools/check-inputs.mjs', 'build-tools/bundle.mjs', 'build-tools/metadata.mjs', 'build-tools/smoke.sh',
]) sources.add('apps/remote-cli/' + filename);
for (const filename of ['LICENSE', 'NOTICE', '.github/workflows/cli.yml']) sources.add(filename);
const materials = [...sources].sort().map(path => {
  const absolute = resolve(root, path);
  assert.ok(absolute.startsWith(root), 'build source must be in the repository');
  return {path, sha256: digest(absolute)};
});
const files = [binary, 'aux.mjs', 'install.sh', 'LICENSE', 'NOTICE', 'NODE-LICENSE', 'sbom.cdx.json'];
const sha = process.env.GITHUB_SHA;
if (sha) assert.match(sha, /^[a-f0-9]{40}$/);
write('build-info.json', {
  format: 'aux-cli-build-v1', signed: false, version: VERSION, platform: 'linux', arch,
  revision: sha || null, run: process.env.GITHUB_RUN_ID || null,
  runtime: {archive: nodeArchive, sha256: runtimeSha},
  materials,
  outputs: files.map(path => ({path, sha256: digest(join(folder, path))})),
});
