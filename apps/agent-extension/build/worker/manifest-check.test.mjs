// The load-time checks Chromium makes on an extension folder (manifest-check.mjs).
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {checkExtension, isSafePortablePathComponent, messageProblems} from './manifest-check.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'aux-manifest-check-'));
after(() => rmSync(root, {recursive: true, force: true}));

/** An extension folder: the files given, as paths to contents. */
function folder(name, files) {
  const dir = path.join(root, name);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
    writeFileSync(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const flipped = {
  manifest_version: 3,
  name: '__MSG_name__',
  default_locale: 'en',
  version: '1.0.0.42506',
  background: {service_worker: 'aux-worker/background.js', type: 'module'},
  content_scripts: [{matches: ['<all_urls>'], js: ['aux-content/core.js'], run_at: 'document_idle'}],
};
const files = {'aux-worker/background.js': '', 'aux-content/core.js': '', '_locales/en/messages.json': {name: {message: 'Aux'}, 'contextmenu@capture': {message: 'Capture'}}};

test("the worker flip's manifest loads: a module worker in a subfolder, one content script, no main-world entry", () => {
  assert.deepEqual(checkExtension(folder('flip', {'manifest.json': flipped, ...files})), []);
});

test("dev-ui-39's manifest is refused as Chromium refused it: `aux` is a Windows device name, so no resource path may pass through it", () => {
  const before = {...flipped, background: {service_worker: 'aux/worker/background.js', type: 'module'}, content_scripts: [{matches: ['<all_urls>'], js: ['aux/content/core.js'], run_at: 'document_idle'}]};
  assert.deepEqual(checkExtension(folder('dev-ui-39', {'manifest.json': before, 'aux/worker/background.js': '', 'aux/content/core.js': '', '_locales/en/messages.json': files['_locales/en/messages.json']})), [
    'background.service_worker "aux/worker/background.js" has "aux", a name Chromium refuses in a resource path (a Windows device name)',
    'content_scripts[0].js[0] "aux/content/core.js" has "aux", a name Chromium refuses in a resource path (a Windows device name)',
  ]);
  // Every declared path, not only the worker's; a pattern with * is matched, not loaded.
  const declared = {...flipped, icons: {16: 'Con.png'}, action: {default_popup: 'a/../b.html'}, web_accessible_resources: [{resources: ['aux/*', 'nul.txt'], matches: ['<all_urls>']}], side_panel: {default_path: '\\side.html'}};
  assert.deepEqual(checkExtension(folder('declared', {'manifest.json': declared, ...files})), [
    'icons.16 "Con.png" has "Con.png", a name Chromium refuses in a resource path (a Windows device name)',
    'action.default_popup "a/../b.html" has "..", a name Chromium refuses in a resource path',
    'side_panel.default_path "\\\\side.html" has a backslash',
    'web_accessible_resources[0].resources[0] "nul.txt" has "nul.txt", a name Chromium refuses in a resource path (a Windows device name)',
  ]);
});

test("the component rule is Chromium's: net/base/filename_util_unittest.cc's safe and unsafe names", () => {
  for (const name of ['a', 'a.txt', 'a b.txt', 'a-b.txt', 'My Computer', 'aux-worker', 'auxiliary', 'console.js']) assert.equal(isSafePortablePathComponent(name), true, name);
  const unsafe = ['', '.', '..', '...', 'con', 'con.zip', 'NUL', 'NUL.zip', '.a', 'a.', 'a"a', 'a<a', 'a>a', 'a?a', 'a/', 'a\\', 'a ', 'a . .', ' Computer', 'My Computer.{a}', 'My Computer.{20D04FE0-3AEA-1069-A2D8-08002B30309D}', 'harmless.scf', 'harmless.url', 'a\\a'];
  // And what follows from the same code: case, trailing dots and spaces, the other devices, clock$, the shell's names, ~ at an end, a format character.
  unsafe.push('AUX', 'Aux.js', 'aux.tar.gz', 'con .', 'COM1', 'lpt9.txt', 'clock$', 'conin$', 'Desktop.ini', 'thumbs.db', 'a~', '~a', 'a\u200bb', 'a\u0007', 'a:b', 'a|b', 'a*b', 'x.LNK', 'x.local');
  for (const name of unsafe) assert.equal(isSafePortablePathComponent(name), false, JSON.stringify(name));
});

test('what Chromium refuses at load: a missing worker or content script, a missing default locale or message, a bad message name', () => {
  const problems = checkExtension(folder('broken', {'manifest.json': {...flipped, name: '__MSG_title__'}, 'aux-content/core.js': '', '_locales/en/messages.json': {name: {message: 'Aux'}, 'contextmenu.capture': {message: 'Capture'}, Name: {message: 'again'}}}));
  assert.deepEqual(problems, [
    'background.service_worker "aux-worker/background.js" is not a file in the folder',
    'en: message name "contextmenu.capture" has a character Chromium refuses (only letters, digits, _ and @)',
    'en: "Name" and "name" are the same name to Chromium (names are case-insensitive)',
    'manifest.json uses __MSG_title__, which the default locale lacks',
  ]);
  assert.deepEqual(checkExtension(folder('nolocale', {'manifest.json': flipped, 'aux-worker/background.js': '', 'aux-content/core.js': ''})), ['default_locale "en" has no _locales/en/messages.json', 'manifest.json uses __MSG_name__, which the default locale lacks']);
  assert.deepEqual(messageProblems('de', {'own@x': {message: 'Hi $who$'}}), ['de: "own@x" uses $who$ with no such placeholder']);
});
