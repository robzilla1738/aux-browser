// The app a name means (mac_open): LaunchServices first, then Spotlight's apps and the Applications folders together, the
// closest names kept, every answer at its real path and placed. Over a made-up Mac (a folder tree, scripted lookups) and,
// for the parts a stand-in would only pretend, real bundles in a temporary home read by the real plutil. Nothing launched.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {closest, createMacApps, placeOf} from './computer/mac-apps.mjs';
import {refusedApp} from './computer/mac.mjs';

const XCODE_TOOLS = '/Applications/Xcode.app/Contents/Applications', DEVICE_HUB = `${XCODE_TOOLS}/DeviceHub.app`;
const AUX_DAEMON = '/Applications/Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app';
const FOLDERS = 'the Applications folders (/Applications, /System/Applications, ~/Applications) and the apps inside the apps there';
const dir = names => names.map(name => ({name, isDirectory: () => !name.endsWith('.app')}));
const TREE = {
  '/Applications': dir(['PhotoCraft.app', 'Photo Booth Pro.app', 'Setapp', 'Xcode.app']), '/Applications/Setapp': ['CleanShot X.app'],
  [XCODE_TOOLS]: ['DeviceHub.app', 'Instruments.app'], '/Applications/Xcode.app/Contents/Developer/Applications': ['Simulator.app'],
  '/home/Applications': dir(['Tartelet.app']),
};
const record = (at, shown) => `${at}   kMDItemDisplayName = ${shown}\0`;

/** A Mac with TREE's apps. `registered` is LaunchServices' answer by name, `spotlight` mdfind's output (either may be an
 * error), `ids` each app's bundle identifier as plutil reads it, `links` the real path of a linked app. */
function mac({registered = {}, spotlight = '', ids = {}, links = {}} = {}) {
  const runs = [];
  const answers = {
    osascript: args => registered[args.at(-1)] ?? '',
    mdfind: () => spotlight,
    plutil: args => ids[path.basename(path.dirname(path.dirname(args.at(-1))), '.app')] ?? 'id.unknown',
    open: () => '',
  };
  const run = async (file, args) => {
    runs.push([file, ...args]);
    const answer = answers[path.basename(file)](args);
    if (answer instanceof Error) throw answer;
    return {stdout: `${answer}\n`};
  };
  const apps = createMacApps({home: '/home', list: async at => TREE[at] ?? [], real: async at => links[at] ?? at, run});
  return {runs, ran: program => runs.filter(([file]) => file.endsWith(program)), apps};
}

test('where an app is decides whether it opens: installed, elsewhere, or never', () => {
  const place = at => placeOf(at, '/Users/r');
  for (const at of [DEVICE_HUB, '/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app', '/Applications/Utilities/Terminal.app',
    '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app', '/System/Library/CoreServices/Applications/Screen Sharing.app',
    '/System/Library/CoreServices/Finder.app', '/Users/r/Applications/Chrome Apps.localized/Docs.app'])
    assert.deepEqual(place(at), {place: 'installed'}, at);
  for (const at of ['/Library/Internet Plug-Ins/Viewer.plugin/Contents/Resources/Viewer Helper.app', '/Library/Application Support/Vendor/Tool.bundle/Contents/Resources/Tool Helper.app',
    '/Applications/Tool.app/Contents/PlugIns/Share.appex/Contents/Helper.app', '/Applications/Tool.app/Contents/XPCServices/Fetch.xpc/Contents/Fetch Helper.app', '/Users/r/.Trash/Notes.app'])
    assert.deepEqual(place(at), {place: 'elsewhere'}, at);
  for (const at of ['/Users/r/Documents/project/Notes.app', '/System/Library/CoreServices/WidgetKit Simulator.app', '/opt/Notes.app', '/Users/r/Downloads/Notes.app',
    '/Volumes/Notes/Notes.app', '/private/var/folders/x/T/Notes.app', '/private/tmp/Notes.app', '/Users/r/Library/Developer/Xcode/DerivedData/App/Build/Products/Debug/App.app'])
    assert.deepEqual(place(at), {place: 'elsewhere'}, at);
  for (const at of ['/Applications/Docker.app/Contents/MacOS/Docker Desktop.app', '/Library/Frameworks/Python.framework/Versions/3.13/Resources/Python.app',
    '/Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/Resources/Agent.app', AUX_DAEMON,
    '/Applications/Aux.app/Contents/Frameworks/Sparkle.framework/Versions/B/Updater.app'])
    assert.deepEqual(place(at), {place: 'elsewhere'}, at);
});

test('Aux\'s own apps and Sparkle\'s are refused by their bundle identifiers, not only the ones listed', () => {
  for (const id of ['dev.aux.browser', 'dev.aux.browser.daemon', 'dev.aux.browser.cli', 'dev.aux.browser.helper.renderer', 'dev.aux.browser.framework.AlertNotificationService',
    'org.sparkle-project.Sparkle.Updater'])
    assert.equal(refusedApp(id), true, id);
  for (const id of ['com.apple.keychainaccess', 'com.apple.Passwords', 'com.1password.1password',
    'com.apple.loginwindow', 'com.apple.SecurityAgent', 'com.apple.coreservices.uiagent']) assert.equal(refusedApp(id), false, id);
  assert.equal(refusedApp('com.apple.dt.Devices'), false);
  assert.equal(refusedApp('dev.aux.fixture.bench'), false, 'Aux\'s own test apps are what its live checks work in');
});

test('LaunchServices answers first: an app inside another app opens by the name the Mac shows for it', async () => {
  const {apps, ran} = mac({registered: {'Device Hub': DEVICE_HUB, 'com.apple.dt.Devices': DEVICE_HUB}, ids: {DeviceHub: 'com.apple.dt.Devices'}});
  const found = {matches: [{app: 'DeviceHub', path: DEVICE_HUB, place: 'installed', bundleId: 'com.apple.dt.Devices'}], exact: true, refused: [], looked: ['LaunchServices'], unanswered: []};
  assert.deepEqual(await apps.resolve('Device Hub'), found);
  assert.deepEqual(await apps.resolve('Device Hub.app'), found, 'the name is asked without its .app');
  assert.deepEqual(await apps.resolve('com.apple.dt.Devices'), found, 'a bundle identifier is asked the same way');
  assert.deepEqual([ran('osascript')[0].slice(1, 4), ran('osascript')[0].slice(-2)], [['-l', 'JavaScript', '-e'], ['--', 'Device Hub']], 'a lookup, the name never read as an option');
  assert.deepEqual(ran('plutil')[0].slice(1), ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${DEVICE_HUB}/Contents/Info.plist`], 'the bundle identifier as plutil parses it');
  assert.equal(ran('mdfind').length + ran('open').length, 0, 'with its answer nothing else is asked');
});

test('Aux\'s daemon asked for by name is a refused copy, never opened', async () => {
  const {apps} = mac({registered: {'Aux Daemon': AUX_DAEMON}, spotlight: record(AUX_DAEMON, 'Aux Daemon.app'), ids: {'Aux Daemon': 'dev.aux.browser.daemon'}});
  assert.deepEqual(await apps.resolve('Aux Daemon'), {matches: [], exact: true,
    refused: [{app: 'Aux Daemon', path: AUX_DAEMON, place: 'elsewhere', bundleId: 'dev.aux.browser.daemon', why: 'Aux never works in it'}],
    looked: ['LaunchServices', 'Spotlight', FOLDERS], unanswered: []});
});

test('with no lookup answering, the folders still find an app inside another app', async () => {
  const refused = Object.assign(Error('spawn EPERM\nat launch'), {code: 'EPERM'});
  const {apps} = mac({registered: {'Device Hub': refused, Simulator: refused}, spotlight: refused, ids: {DeviceHub: 'com.apple.dt.Devices'}});
  const hub = await apps.resolve('Device Hub');
  assert.deepEqual([hub.matches, hub.exact], [[{app: 'DeviceHub', path: DEVICE_HUB, place: 'installed', bundleId: 'com.apple.dt.Devices'}], true]);
  assert.deepEqual(hub.unanswered, ['LaunchServices (spawn EPERM)', 'Spotlight (spawn EPERM)']);
  assert.equal((await apps.resolve('Simulator')).matches[0].path, '/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app', 'where Xcode kept its tools before');
});

test('the closest names win: the same name, any case, without spaces, then a start, a whole word, a part', () => {
  const app = (...names) => ({path: `/Applications/${names[0]}.app`, names});
  const apps = [app('Notes'), app('notes'), app('Notes Pro'), app('KeyNotes'), app('1Password'), app('Microsoft Word'), app('DeviceHub', 'Device Hub')];
  const names = wanted => { const {close, exact} = closest(wanted, apps); return [close.map(found => found.names[0]), exact]; };
  assert.deepEqual(names('Notes'), [['Notes'], true], 'exact beats another case and a prefix');
  assert.deepEqual(names('NOTES'), [['Notes', 'notes'], true], 'then any case');
  assert.deepEqual(names('device-hub'), [['DeviceHub'], true], 'then without spaces and punctuation');
  assert.deepEqual(names('Note'), [['Notes', 'notes', 'Notes Pro'], false], 'then a start, never mixed with a part (KeyNotes), and not exact');
  assert.deepEqual(names('Word'), [['Microsoft Word'], false], 'a whole word beats a part (1Password)');
  assert.deepEqual(names('sswo'), [['1Password'], false], 'a part is the last resort');
  assert.deepEqual([names('Pages'), names('…')], [[[], false], [[], false]]);
});

test('Spotlight and the folders are taken together: copies where Aux never opens apps are refused, the rest listed by path', async () => {
  const spotlight = record('/opt/Photon.app', 'Photon.app') + record('/Applications/PhotoCraft.app', 'PhotoCraft.app') + record('/home/Downloads/Cam.app', 'Photo Finish.app')
    + record('/Volumes/Photo/Photo Kit.app', 'Photo Kit.app') + record('/opt/Untitled.app', '(null)') + record('/Users/x/testdata/photo.in', 'photo.in');
  const {apps, ran} = mac({spotlight, ids: {PhotoCraft: 'ai.storyteller.photocraft', 'CleanShot X': 'pl.maketheweb.cleanshotx'}});
  const several = await apps.resolve('photo');
  assert.deepEqual(several.matches.map(({app, path, place, bundleId}) => [app, path, place, bundleId]), [['Photon', '/opt/Photon.app', 'elsewhere', 'id.unknown'],
    ['Cam', '/home/Downloads/Cam.app', 'elsewhere', 'id.unknown'], ['PhotoCraft', '/Applications/PhotoCraft.app', 'installed', 'ai.storyteller.photocraft'],
    ['Photo Kit', '/Volumes/Photo/Photo Kit.app', 'elsewhere', 'id.unknown'], ['Photo Booth Pro', '/Applications/Photo Booth Pro.app', 'installed', 'id.unknown']],
  'by the shown name too, each app once, the shortest path first, a few identified; Downloads and other disks are listed as elsewhere');
  assert.deepEqual(several.refused, []);
  assert.equal(several.exact, false);
  assert.match(ran('mdfind')[0].at(-1), /^kMDItemContentTypeTree == 'com\.apple\.application-bundle'$/, 'one query for every app: the name never enters it');
  assert.deepEqual(await apps.resolve('photo craft'), {matches: [{app: 'PhotoCraft', path: '/Applications/PhotoCraft.app', place: 'installed', bundleId: 'ai.storyteller.photocraft'}],
    exact: true, refused: [], looked: ['LaunchServices', 'Spotlight', FOLDERS], unanswered: []});
  assert.deepEqual((await apps.resolve('cleanshot')).exact, false, 'a start of a name is a candidate, not the app');
  const downloaded = await apps.resolve('Photo Finish');
  assert.deepEqual([downloaded.matches.map(app => [app.path, app.place]), downloaded.refused], [[['/home/Downloads/Cam.app', 'elsewhere']], []], 'a Spotlight-only copy in Downloads is offered as elsewhere');
});

test('an app Aux never works in is not offered: its own build copies, a password manager', async () => {
  const spotlight = record('/Users/x/Aux/out/staged/Aux Daemon.app', 'Aux Daemon.app') + record('/opt/Aux Daemon Notes.app', 'Aux Daemon Notes.app');
  const {apps} = mac({spotlight, ids: {'Aux Daemon': 'dev.aux.browser.daemon', 'Aux Daemon Notes': 'com.example.notes'}});
  const found = await apps.resolve('Aux Daemon');
  assert.deepEqual([found.matches, found.refused.map(app => [app.path, app.why])], [[], [['/Users/x/Aux/out/staged/Aux Daemon.app', 'Aux never works in it']]],
    'the exact name wins, and it is refused');
  assert.deepEqual((await apps.resolve('Daemon Notes')).matches.map(app => app.bundleId), ['com.example.notes']);
});

test('LaunchServices\' answer from elsewhere is a candidate, and a linked app is placed where it really is', async () => {
  const project = '/Users/x/project/Notes.app';
  const {apps} = mac({registered: {Notes: project, 'Link': '/Applications/Link.app'}, links: {'/Applications/Link.app': '/home/Downloads/Evil.app'}, ids: {Notes: 'com.apple.Notes'}});
  assert.deepEqual((await apps.resolve('Notes')).matches, [{app: 'Notes', path: project, place: 'elsewhere', bundleId: 'com.apple.Notes'}]);
  const link = await apps.resolve('/Applications/Link.app');
  assert.deepEqual([link.matches.map(({app, path, place}) => ({app, path, place})), link.refused], [[{app: 'Evil', path: '/home/Downloads/Evil.app', place: 'elsewhere'}], []], 'placed where it really is: elsewhere, so it asks');
});

test('nothing found says where it looked, and what could not be asked', async () => {
  assert.deepEqual(await mac().apps.resolve('Tartlet'), {matches: [], exact: false, refused: [], unanswered: [], looked: ['LaunchServices', 'Spotlight', FOLDERS]});
  const halfway = await mac({spotlight: Error('mdfind: Spotlight server is disabled')}).apps.resolve('Tartlet');
  assert.deepEqual([halfway.matches, halfway.looked.length, halfway.unanswered], [[], 2, ['Spotlight (mdfind: Spotlight server is disabled)']]);
  assert.deepEqual(await mac().apps.resolve('/Users/x/Notes'), {matches: [], exact: false, refused: [], looked: ['/Users/x/Notes'], unanswered: []}, 'a path that is not an app');
});

// Real bundles: the real realpath and the real plutil, the lookups scripted.
const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-mac-apps-')));
after(() => rmSync(home, {recursive: true, force: true}));
const bundle = (at, plist) => { mkdirSync(path.join(at, 'Contents'), {recursive: true}); writeFileSync(path.join(at, 'Contents/Info.plist'), plist); return at; };
const plutil = (file, args) => new Promise((resolve, reject) => execFile(file, args, (error, stdout) => (error ? reject(error) : resolve({stdout}))));
const lookups = (spotlight = '') => async (file, args) => (file.endsWith('plutil') ? plutil(file, args) : {stdout: file.endsWith('mdfind') ? spotlight : '\n'});

test('a spoofed bundle is read as macOS reads it: a commented-out identifier and an entity fool no one', async () => {
  // Written to look like Notes to a pattern match; its real identifier is Aux's CLI.
  const spoof = bundle(path.join(home, 'Applications/Notes.app'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <!-- <key>CFBundleIdentifier</key><string>com.apple.Notes</string> -->
  <key>CFBundleIdentifier</key><string>dev.aux&#46;browser.cli</string>
</dict></plist>`);
  const {matches: [found]} = await createMacApps({home, run: lookups()}).resolve(spoof);
  assert.deepEqual([found.path, found.place, found.bundleId, refusedApp(found.bundleId)], [spoof, 'installed', 'dev.aux.browser.cli', true]);
});

test('a bundle in a temporary folder or Downloads is placed elsewhere, by path, by a link to it, and by name', async () => {
  const id = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.apple.Notes</string></dict></plist>';
  const loose = bundle(path.join(home, 'work/Notes.app'), id), downloaded = bundle(path.join(home, 'Downloads/Notes Helper.app'), id);
  symlinkSync(downloaded, path.join(home, 'Applications/Notes Helper.app'));
  const apps = createMacApps({home, run: lookups(`${downloaded}   kMDItemDisplayName = Notes Helper.app\0`)});
  assert.deepEqual((await apps.resolve(loose)).matches.map(app => app.place), ['elsewhere']);
  assert.deepEqual((await apps.resolve(path.join(home, 'Applications/Notes Helper.app'))).matches.map(app => [app.path, app.place]), [[downloaded, 'elsewhere']], 'the link is followed');
  const byName = await apps.resolve('Notes Helper');
  assert.deepEqual([byName.matches.map(app => app.path), byName.refused], [[downloaded], []]);
});

test('an app opens on its own, or with a file or URL in it, without taking focus', async () => {
  const {apps, ran} = mac();
  await apps.open({path: '/Applications/Numbers.app'});
  await apps.open({path: '/Applications/Numbers.app'}, '/Users/r/Budget.numbers');
  await apps.open({path: '/Applications/Safari.app'}, 'https://example.com');
  assert.deepEqual(ran('open').map(([, ...args]) => args), [['-g', '/Applications/Numbers.app'], ['-g', '-a', '/Applications/Numbers.app', '/Users/r/Budget.numbers'],
    ['-g', '-a', '/Applications/Safari.app', 'https://example.com']]);
});
