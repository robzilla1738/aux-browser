import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {appIcons, listOpenApps, opensWith} = await import(new URL('../src/open-apps.ts', import.meta.url).href);

const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-open-apps-')));
after(() => rmSync(temp, {recursive: true, force: true}));
const control = path.join(temp, 'home', 'control'), task = path.join(temp, 'home', 'task'), elsewhere = path.join(temp, 'Documents');
for (const folder of [control, task, elsewhere]) mkdirSync(folder, {recursive: true});
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

test('application icons come from the native helper; unknown apps stay null', async () => {
  let trimmed;
  const icons = await appIcons(['com.apple.TextEdit', 'missing.app'], control, async folder => { trimmed = folder; }, {run: (command, input) => {
    assert.equal(command, 'app-icons');
    const {bundleIds, iconDirectory} = JSON.parse(input);
    assert.deepEqual(bundleIds, ['com.apple.TextEdit', 'missing.app']);
    assert.equal(iconDirectory, path.join(control, 'cache/preview-images'));
    const file = path.join(iconDirectory, 'textedit.png');
    writeFileSync(file, PNG);
    return JSON.stringify({icons: {'com.apple.TextEdit': file}});
  }});
  assert.deepEqual(icons, {'com.apple.TextEdit': `data:image/png;base64,${PNG.toString('base64')}`, 'missing.app': null});
  assert.equal(trimmed, path.join(control, 'cache/preview-images'));
});

const REFUSED = {input: 'Fixed input requires selected file authority outside private roots', output: 'Fixed builtin output authority unavailable'};
const refuse = message => { throw Object.assign(new Error(message), {code: 'AUX_FIXED_BUILTIN_REFUSED'}); };
const isInside = (root, file) => file === root || file.startsWith(root + path.sep);

/** The host's plain binding (no selected scope) over an add-on that answers `apps` and draws each `icon` it names. */
function host(apps) {
  const asked = [];
  const run = (command, input) => {
    const {filePath, iconDirectory} = JSON.parse(input);
    asked.push([command, Object.keys(JSON.parse(input))]);
    const real = (() => { try { return realpathSync(filePath); } catch { return path.resolve(filePath); } })();
    if ([control, task].some(root => isInside(root, real))) refuse(REFUSED.input);
    const found = (() => { try { return statSync(real); } catch { return undefined; } })();
    if (found && !(found.isDirectory() || (found.isFile() && found.nlink === 1))) refuse(REFUSED.input);
    // An output is checked when it is given (AuxFixedBuiltins.inc): a list with no icons asks for none.
    if (iconDirectory !== undefined && (typeof iconDirectory !== 'string' || !isInside(path.join(control, 'cache', 'preview-images'), path.resolve(iconDirectory)))) refuse(REFUSED.output);
    if (!found) return JSON.stringify({error: 'File not found'});
    return JSON.stringify({apps: apps.map(({icon, ...app}) => {
      if (!icon || !iconDirectory) return app;
      writeFileSync(path.join(iconDirectory, `${icon}.png`), PNG);
      return {...app, iconPath: path.join(iconDirectory, `${icon}.png`)};
    })});
  };
  return {asked, run};
}
function trims() {
  const folders = [];
  return {folders, trim: async folder => void folders.push(folder)};
}

test('a file outside Aux\'s roots: the utilities\' order and default, icons as data URLs from preview-images, rows without a name or path skipped, the cache trimmed', async () => {
  const file = path.join(elsewhere, 'notes.md');
  writeFileSync(file, '# notes');
  const utilities = host([
    {appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app', default: true, icon: 'com.apple.TextEdit'},
    {appName: 'Xcode', appPath: '/Applications/Xcode.app'},
    {appName: '', appPath: '/Applications/Nameless.app'}, {appName: 'Pathless'},
    {appName: 'BBEdit', appPath: '/Applications/BBEdit.app', default: false}]);
  const upkeep = trims();
  assert.deepEqual(await listOpenApps(file, control, upkeep.trim, utilities), [
    {appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app', default: true, iconDataUrl: `data:image/png;base64,${PNG.toString('base64')}`},
    {appName: 'Xcode', appPath: '/Applications/Xcode.app'},
    {appName: 'BBEdit', appPath: '/Applications/BBEdit.app'}]);
  assert.deepEqual(utilities.asked, [['list-open-apps', ['filePath', 'iconDirectory']]]);
  assert.deepEqual(upkeep.folders, [path.join(control, 'cache', 'preview-images')]);
});

test('a file nothing opens: an empty list, and the cache left alone', async () => {
  const file = path.join(elsewhere, 'data.bin');
  writeFileSync(file, 'x');
  const upkeep = trims();
  assert.deepEqual(await listOpenApps(file, control, upkeep.trim, host([])), []);
  assert.deepEqual(upkeep.folders, []);
});

test('a chat\'s file is inside the task root: the host refuses it, and the refusal is the error', async () => {
  const artifact = path.join(task, 'u', '0', 'sessions', 'c1', 'artifacts', 'plan.md');
  mkdirSync(path.dirname(artifact), {recursive: true});
  writeFileSync(artifact, '# plan');
  await assert.rejects(listOpenApps(artifact, control, async () => {}, host([{appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app'}])), {message: REFUSED.input});
  await assert.rejects(listOpenApps(path.join(control, 'settings.json'), control, async () => {}, host([])), {message: REFUSED.input});
});

test('a missing file is the utilities\' error; without the utilities there are no apps', async () => {
  await assert.rejects(listOpenApps(path.join(elsewhere, 'gone.md'), control, async () => {}, host([])), {message: 'File not found'});
  assert.deepEqual(await listOpenApps(path.join(elsewhere, 'notes.md'), control, async () => {}, undefined), []);
});

test('"Open with" checks its one app against the list macOS gives, asking for no icons', () => {
  const file = path.join(elsewhere, 'open-with.md');
  writeFileSync(file, '# notes');
  const utilities = host([{appName: 'TextEdit', appPath: '/System/Applications/TextEdit.app', icon: 'com.apple.TextEdit'}]);
  assert.deepEqual([opensWith(file, '/System/Applications/TextEdit.app', utilities), opensWith(file, '/Applications/Other.app', utilities)], [true, false]);
  assert.deepEqual(utilities.asked, [['list-open-apps', ['filePath']], ['list-open-apps', ['filePath']]]);
  assert.equal(opensWith(file, '/System/Applications/TextEdit.app', undefined), false, 'outside Aux nothing is listed');
});
