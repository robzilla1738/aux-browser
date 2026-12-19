import {createHash} from 'node:crypto';
import {appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));

// Each Vite invocation observes its own output, including chunks built inside workers.
// Module IDs contain absolute paths. Only the temporary build directory sees these.
export function noticeInputs(scope) {
  const trace = process.env.AUX_NOTICE_TRACE;
  if (!trace) return false;
  return {
    name: 'aux-notice-inputs',
    generateBundle(_options, bundle) {
      const files = {};
      for (const [name, item] of Object.entries(bundle)) {
        const ids = item.type === 'chunk' ? Object.keys(item.modules) : item.originalFileNames ?? [];
        files[name] = ids.filter(id => id.includes('node_modules/'));
      }
      appendFileSync(trace, JSON.stringify({scope, files}) + '\n');
    },
  };
}

function packageRoot(id) {
  const marker = 'node_modules/';
  const start = id.lastIndexOf(marker) + marker.length;
  const name = id.slice(start).split('/').slice(0, id[start] === '@' ? 2 : 1).join('/');
  const folder = realpathSync(path.resolve(root, id.slice(0, start), name));
  if (!folder.startsWith(path.join(root, 'node_modules') + path.sep)) throw Error('Package outside extension ' + name);
  return folder;
}

function dependencies(trace, dist) {
  const outputs = readJSON(path.join(dist, 'aux/pages.json')).sha256;
  const packages = new Map();
  const scopes = new Set();
  for (const line of readFileSync(trace, 'utf8').trim().split('\n')) {
    const {scope, files} = JSON.parse(line);
    scopes.add(scope);
    for (const [output, ids] of Object.entries(files)) {
      if (ids.length && !Object.hasOwn(outputs, output)) throw Error('Unrecorded output ' + output);
      for (const folder of new Set(ids.map(packageRoot))) {
        if (!packages.has(folder)) packages.set(folder, new Set());
        packages.get(folder).add(output);
      }
    }
  }
  for (const scope of ['pages', 'worker', 'aux-worker/background.js']) {
    if (!scopes.has(scope)) throw Error('Missing extension build trace for ' + scope);
  }
  if (!packages.size) throw Error('No extension dependencies observed');
  return packages;
}

export function writeNotices(trace, dist, destination) {
  const sections = [];
  const inventory = {};
  const extras = '../../scripts/release/extension-notices/';
  function add(title, file, expected, section) {
    const data = readFileSync(path.resolve(root, file));
    if (expected && sha256(data) !== expected) throw Error('Changed license for ' + title);
    const text = data.toString('utf8');
    if (section && !text.includes(section)) throw Error('Missing license section for ' + title);
    const notice = (section ? text.slice(text.indexOf(section)) : text).trim();
    if (notice.length < 100) throw Error('Incomplete notice for ' + title);
    sections.push(title + '\n\n' + notice + '\n');
  }

  const entries = new Map();
  for (const [folder, outputs] of dependencies(trace, dist)) {
    const manifest = path.join(folder, 'package.json');
    const {name, version, license} = readJSON(manifest);
    if (!name || !version || typeof license !== 'string') throw Error('Missing package metadata in ' + folder);
    const key = name + '@' + version;
    const files = readdirSync(folder, {withFileTypes: true})
      .filter(file => file.isFile() && /^(licen[cs]e|copyright|notice|copying)([-_.]|$)/i.test(file.name))
      .map(file => file.name).sort();
    const metadata = {
      manifest: sha256(readFileSync(manifest)),
      notices: Object.fromEntries(files.map(file => [file, sha256(readFileSync(path.join(folder, file)))])),
    };
    const previous = entries.get(key);
    if (previous) {
      if (JSON.stringify(previous.metadata) !== JSON.stringify(metadata)) throw Error('Conflicting notices for ' + key);
      for (const output of outputs) previous.outputs.add(output);
    } else {
      entries.set(key, {name, version, license, files, metadata, folder, outputs});
    }
  }

  for (const key of [...entries.keys()].sort()) {
    const {name, version, license, files, folder, outputs, metadata} = entries.get(key);
    const title = `${name} ${version} (${license})`;
    const start = sections.length;
    for (const file of files) add(title + ' / ' + file, path.join(folder, file));
    if (!files.length && name === 'lru_map') add(title, path.join(folder, 'README.md'), null, '# MIT license');
    if (!files.length && name === '@lobehub/icons-static-svg') add(title, extras + 'LOBEHUB-LICENSE.txt');
    if (sections.length === start) throw Error('Missing third-party notice for ' + key);
    inventory[key] = {license, manifestSha256: metadata.manifest, outputs: [...outputs].sort(), noticeSha256: sha256(sections.slice(start).join(''))};
  }

  const {web, vt} = readJSON(path.join(dist, 'aux/ghostty-inputs.json'));
  add('Ghostty Web ' + web.revision, 'node_modules/ghostty-web/LICENSE', web.licenseSha256);
  add('Ghostty ' + vt.revision, extras + 'GHOSTTY-LICENSE.txt', vt.licenseSha256);
  add('uucode 0.2.0', extras + 'uucode/LICENSE.md', '312e901e142be2477b4ca859e9311f9e3f80d33372991759b7921c1893605f33');
  add('uucode UTF-8 decoder', extras + 'uucode/licenses/LICENSE_Bjoern_Hoehrmann', 'de219cece932aad5a817bf763393d8d149d378a15d2ad5320e3331eac07626dd');
  add('uucode Unicode data', extras + 'uucode/licenses/LICENSE_unicode', '1eda5a3b026870c737b22e8bcd4954338612c790db688242e003f41a4fa95175');
  add('z2d 0.10.0 source', extras + 'z2d/SOURCE.txt', 'fd4006794bc9a7e6850bd224fbf9270574c7a30e8213fac95190235d7c354897');
  add('z2d credits', extras + 'z2d/LICENSE', '3ca3ed7707db3f5561bff7c2eec62ee1c127947af928189572148f122917b474');
  add('Mozilla Public License 2.0', extras + 'z2d/COPYING', '3f3d9e0024b1921b067d6f7f88deb4a60cbe7a78e76c64e3f1d7fc3b779b9d04');
  for (const name of ['OPENCODE', 'T3CODE']) add(name, extras + name + '-LICENSE.txt');
  add('Lucide and Feather', '../../vendor/aux-icons/LUCIDE-LICENSE.txt');
  add('qrcode.react', 'public/aux/qrcode.react-LICENSE.txt');
  add('Geist', '../../assets/extension-art/Geist-OFL.txt');
  const font = path.join(root, 'src/chat/code/openmono-nerd');
  add('OpenMono Nerd', path.join(font, 'OFL.txt'));
  for (const file of readdirSync(path.join(font, 'licenses')).sort()) {
    if (file.endsWith('.txt')) add('OpenMono Nerd / ' + file.slice(0, -4), path.join(font, 'licenses', file));
  }
  const notices = sections.join('\n' + '-'.repeat(78) + '\n\n');
  mkdirSync(destination, {recursive: true});
  writeFileSync(path.join(destination, 'THIRD-PARTY-NOTICES.txt'), notices);
  writeFileSync(path.join(destination, 'packages.json'), JSON.stringify({sha256: sha256(notices), packages: inventory}, null, 2) + '\n');
  console.log(`${entries.size} packages and ${sections.length} notice sections`);
}
