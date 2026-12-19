// The Settings pages' rules: the acceptance lists of settings-general.md, settings-appearance.md,
// settings-shortcuts.md, settings-memory-configure.md, settings-archived-chats.md and settings-projects.md.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {APP_ICONS, nearestZoom, tabRows, ZOOM_FACTORS, zoomPercent} from './appearance.ts';
import {AURA_DEFAULTS, auraOf, CUSTOM_TINT_STRENGTH, chooseTile, editableColors, galleryOf, isTile, PREVIEW_DELAY_MS, themeEditor, withAura, withColors, withGrain, type Tokens} from './theme.ts';
import {pageNumber, pageOf, plainPreview, requestFor, shortAge} from './archived.ts';
import {bannerText, canSaveLanguages, GENERAL, healthPollMs, isMovingStatus, languageSummary, languagesToSave, resetSearchRanking, ROWS, serviceDescription, updateDescription} from './general.ts';
import {hours, indexPollMs, indexView, percent, shownRows, type IndexStatus, type MemorySettings} from './memory.ts';
import {actionsOf, confirmation, dateLabel, split} from './projects.ts';
import {describeSpace, signInChoices, type ListedSpace} from './spaces.ts';
import {createRecorder, defaultUnlessTaken, descriptionOf, duplicateOf, exportedShortcuts, failureDescription, fallbackBindings, grouped, importable, importedMappings, INVALID_CHORD, isShortcutsFile, recorded, review, reviewSummary, saveShortcut, shownKeys, titleOf, written, type Binding, type KeyPress, type RecorderState} from './shortcuts.ts';

// ---- General

test('the default-browser banner shows only when Aux is not the default, and names the policy', () => {
  assert.deepEqual([bannerText(undefined), bannerText({isDefault: true, canSet: true, policyDisabled: false}), bannerText({isDefault: false, canSet: true, policyDisabled: false}), bannerText({isDefault: false, canSet: false, policyDisabled: true})], [undefined, undefined, 'Aux works best as your default browser', 'Default browser is managed by your organization']);
});

const LANGUAGES = [{code: 'en-US', displayName: 'English (United States)'}, {code: 'de', displayName: 'German'}, {code: 'pt', displayName: 'Portuguese'}, {code: 'ja', displayName: 'Japanese'}];

test('preferred languages: two names and how many more; Save needs a change and a list; duplicates and unknown codes are not sent', () => {
  assert.deepEqual([languageSummary([], LANGUAGES), languageSummary(['de'], LANGUAGES), languageSummary(['de', 'pt', 'ja', 'en-US'], LANGUAGES)], ['No preferred languages', 'German', 'German, Portuguese +2 more']);
  assert.deepEqual(languagesToSave(['de', 'xx', 'de', 'pt'], LANGUAGES), ['de', 'pt']);
  assert.deepEqual([canSaveLanguages(['de', 'pt'], ['de', 'pt'], false), canSaveLanguages(['pt', 'de'], ['de', 'pt'], false), canSaveLanguages([], ['de'], false), canSaveLanguages(['de'], ['de', 'pt'], true)], [false, true, false, false]);
});

test('the Browser row’s description follows the status table', () => {
  const said = (status?: string, message?: string) => updateDescription('1.0.0', status || message ? {...(status ? {status} : {}), ...(message ? {message} : {})} : undefined, true);
  assert.deepEqual(
    [said(), said('updated'), said('nearly_updated'), said('disabled_by_admin'), said('disabled'), said('deferred'), said('failed_offline'), said('need_permission_to_update'), said('updating'), said('updated', 'Rolling out.')],
    ['Current version is v1.0.0', 'Current version is v1.0.0. Aux is up to date.', 'Current version is v1.0.0. Restart to finish updating.', 'Updates are disabled by your administrator.', 'Aux 1.0.0 · local build', 'Current version is v1.0.0. Update is deferred.', 'Current version is v1.0.0. Update check failed.', 'Current version is v1.0.0. Update requires permission.', 'Current version is v1.0.0. Checking for updates.', 'Rolling out.'],
  );
  assert.deepEqual([updateDescription(undefined, undefined, true), updateDescription('1.0.0', {status: 'updated'}, false)], ['Current version unavailable', 'Browser update controls unavailable']);
  assert.deepEqual(['checking', 'updating', 'deferred', 'updated', undefined].map(isMovingStatus), [true, true, true, false, false]);
});

test('the Background service row: pending, silent, running, and the restart line by the remembered-lag rule', () => {
  const at = (version: string, startedAt: number) => ({version, startedAt});
  assert.deepEqual([serviceDescription(undefined, '2.0', '1.0.0', undefined).description, serviceDescription(null, '2.0', '1.0.0', undefined).description], ['Checking background service version.', 'Background service is not responding. Restart Aux.']);
  assert.deepEqual([serviceDescription(at('2.0', 1), '2.0', '1.0.0', undefined), serviceDescription(at('2.0', 1), '2.0', undefined, undefined)], [{description: 'Aux 1.0.0. Running normally.'}, {description: 'Running normally.'}]);
  const restart = 'Restart Aux to finish updating the background service.';
  // A new mismatch asks for a restart and is remembered with the daemon's start time.
  const first = serviceDescription(at('1.9', 100), '2.0', '1.0.0', undefined);
  assert.deepEqual(first, {description: restart, remember: {lag: '1.9→2.0', startedAt: 100}});
  // The same daemon process keeps asking; one that restarted and still differs does not.
  assert.deepEqual(serviceDescription(at('1.9', 100), '2.0', '1.0.0', first.remember), {description: restart});
  assert.deepEqual(serviceDescription(at('1.9', 250), '2.0', '1.0.0', first.remember), {description: 'Aux 1.0.0. Running normally.'});
  // A different mismatch is new again.
  assert.equal(serviceDescription(at('1.8', 250), '2.0', '1.0.0', first.remember).remember?.lag, '1.8→2.0');
  assert.deepEqual([healthPollMs(undefined), healthPollMs(null), healthPollMs(at('2.0', 1))], [2_000, 2_000, 30_000]);
});


test('reset learned search ranking is searchable in General and invokes the reset action', async () => {
  assert.ok(GENERAL.sections[0]!.fields.includes(ROWS.resetSearchRanking));
  let resets = 0;
  await resetSearchRanking({resetRanking: async () => { resets++; }});
  assert.equal(resets, 1);
});

// ---- Appearance

test('zoom shows the nearest listed percentage for a stored factor', () => {
  assert.deepEqual(ZOOM_FACTORS.map(zoomPercent), [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500]);
  assert.deepEqual([nearestZoom(1), nearestZoom(0.3333), nearestZoom(1.2), nearestZoom(9), nearestZoom(0.1)].map(zoomPercent), [100, 33, 125, 500, 25]);
});

test('the second group follows the tab style, and the icon grid has a column for each edge light', () => {
  assert.deepEqual([tabRows('horizontal'), tabRows('vertical')], [['shrinkTabs'], ['addressPosition', 'newTabPosition', 'sidebarBookmarks', 'spacesAtBottom']]);
  assert.deepEqual([APP_ICONS.length, APP_ICONS.slice(0, 4).map(icon => icon.label), new Set(APP_ICONS.map(icon => icon.index)).size], [10, ['Aurora', 'Aurora light', 'Lagoon', 'Lagoon light'], 10]);
});

const BUILT_IN: Tokens = {version: 1, tint: '#1F62FF', tintStrength: 1, modes: {for: '#1F62FF', light: {colors: ['#E1EDFB', '#8CCBF5', '#4C86FF'], accent: '#1F55D6'}, dark: {colors: ['#070E24', '#1C7DC0', '#2A5EF0'], accent: '#6FB2FF'}}};

test('a theme tile changes only the colors; the mode, grain, background, material, effect and aura stay', () => {
  const mine: Tokens = {version: 1, scheme: 'dark', grain: 0.4, background: '#101010', material: 'soft', effect: 'flat', aura: {...AURA_DEFAULTS, height: 0.9}, tint: '#2E6F95', tintStrength: 0.5, accent: '#ff0000'};
  const {tint: _tint, tintStrength: _strength, accent: _accent, ...look} = mine;
  assert.deepEqual(chooseTile(mine, BUILT_IN), {...look, ...BUILT_IN});
  assert.deepEqual(chooseTile(mine, {version: 1}), look, 'the default tile takes the colors away');
  assert.deepEqual([isTile(chooseTile(mine, BUILT_IN), BUILT_IN), isTile({...BUILT_IN, tintStrength: 0.4}, BUILT_IN), isTile(mine, BUILT_IN)], [true, true, false]);

  const saved: Tokens = {version: 1, tint: '#1F62FF', tintStrength: 0.8, effect: 'aura', grain: 0.25, aura: {...AURA_DEFAULTS, height: 0.75}};
  assert.deepEqual(chooseTile(mine, saved, true), {...saved, scheme: 'dark'}, 'a saved custom theme restores its full look while keeping only the mode');
  assert.equal(isTile({...saved, scheme: 'light'}, saved, true), true, 'saved tile matches regardless of mode');
  assert.equal(isTile({...saved, grain: 0.5}, saved, true), false, 'changing grain deselects a saved theme tile');
  const gallery = galleryOf({success: true, selected: -1, defaultName: 'Default', presets: [{name: 'Tide', tokens: BUILT_IN, shades: {light: ['#E1EDFB'], dark: ['#070E24']}}]}, [{id: 's1', name: 'My Tide', tokens: saved}], {...saved, scheme: 'dark'});
  assert.equal(gallery.find(tile => tile.key === 'saved:s1')?.saved?.id, 's1');
});

test('editing colors makes a built-in theme custom: its shades and accent go and it takes the custom strength; a custom theme keeps its own', () => {
  assert.deepEqual(editableColors(BUILT_IN, 'dark', undefined), ['#070E24', '#1C7DC0', '#2A5EF0']);
  assert.deepEqual(withColors({...BUILT_IN, grain: 0.2}, ['#E1EDFB', '#FF0055']), {version: 1, grain: 0.2, tint: '#E1EDFB', tintStrength: CUSTOM_TINT_STRENGTH, colors: ['#E1EDFB', '#FF0055']});
  assert.deepEqual(withColors({version: 1, tint: '#112233', tintStrength: 0.3, colors: ['#112233', '#445566'], accent: '#112233'}, ['#778899']), {version: 1, tint: '#778899', tintStrength: 0.3}, 'one color has no colors list');
});

test('the aura is its defaults until one is moved, then all five are written; a grain under 0.01 is none', () => {
  assert.deepEqual(auraOf({}), {height: 0.53, spread: 1, glow: 0.36, origin: 'center', rim: true});
  const raised = withAura({version: 1}, {height: 0.8});
  assert.deepEqual([raised.aura, withAura(raised, {height: 0.53})], [{...AURA_DEFAULTS, height: 0.8}, {version: 1}]);
  assert.deepEqual([withGrain({grain: 0.5}, 0.004), withGrain({}, 0.333)], [{}, {grain: 0.33}]);
});

test('the theme editor: calls in order with the latest revision, a preview only once the control rests, a refusal as a failure, cancel only for a preview never applied', async () => {
  const calls: unknown[][] = [];
  let revision = 7;
  const answer = (name: string, reply: (input: {revision?: number}) => object) => (...input: {revision?: number}[]) => (calls.push([name, ...input]), Promise.resolve(reply(input[0] ?? {})));
  const editor = themeEditor({
    getThemeState: answer('getThemeState', () => ({success: true, revision, tokens: {}, presets: []})),
    previewTheme: answer('previewTheme', () => ({success: true, revision: ++revision})),
    applyTheme: answer('applyTheme', input => (input.revision === revision ? {success: true, revision: ++revision, tokens: {}} : {success: false, error: 'Stale.'})),
    cancelTheme: answer('cancelTheme', () => ({success: true})),
  }, () => {});
  await assert.rejects(editor.apply({}), {message: 'Theme editor is not ready.'});
  await editor.load();
  editor.preview({grain: 0.1});
  editor.preview({grain: 0.2});
  await new Promise(resolve => setTimeout(resolve, PREVIEW_DELAY_MS + 40));
  await editor.apply({grain: 0.2});
  assert.deepEqual(calls, [['getThemeState'], ['previewTheme', {tokens: {grain: 0.2}, revision: 7}], ['applyTheme', {tokens: {grain: 0.2}, revision: 8}]]);
  editor.leave();
  assert.equal(calls.length, 3, 'nothing to cancel after an apply');
  revision = 99;
  await assert.rejects(editor.apply({}), {message: 'Stale.'});
  editor.preview({grain: 0.3});
  editor.leave();
  await new Promise(resolve => setTimeout(resolve, PREVIEW_DELAY_MS + 40));
  assert.deepEqual(calls.slice(4).map(([name]) => name), ['cancelTheme'], 'a preview still waiting is dropped and the browser told');
});

test('the theme editor in a Space with its own theme: a read and a cancel send only the scope, a change its revision too', async () => {
  const calls: unknown[][] = [];
  const answer = (name: string, reply: object) => (...input: unknown[]) => (calls.push([name, ...input]), Promise.resolve(reply));
  const editor = themeEditor({
    getThemeState: answer('getThemeState', {success: true, revision: 3, tokens: {}, presets: []}),
    previewTheme: answer('previewTheme', {success: true, revision: 4}),
    applyTheme: answer('applyTheme', {success: true, revision: 5, tokens: {}}),
    cancelTheme: answer('cancelTheme', {success: true}),
  }, () => {}, () => {}, () => 'space');
  await editor.load();
  await editor.apply({grain: 0.2});
  // Reloaded after a change (the page reads the theme again on focus): the browser takes {scope} alone on a read.
  await editor.load();
  editor.preview({grain: 0.3});
  editor.leave();
  await new Promise(resolve => setTimeout(resolve, PREVIEW_DELAY_MS + 40));
  assert.deepEqual(calls, [
    ['getThemeState', {scope: 'space'}],
    ['applyTheme', {tokens: {grain: 0.2}, revision: 3, scope: 'space'}],
    ['getThemeState', {scope: 'space'}],
    ['cancelTheme', {scope: 'space'}],
  ]);
});

// ---- Shortcuts

const binding = (commandId: number, group: string, serializedShortcut = '', more: Partial<Binding> = {}): Binding => ({commandId, title: `Command ${commandId}`, group, shortcut: serializedShortcut, defaultShortcut: '', serializedShortcut, defaultSerializedShortcut: '', isCustomized: false, ...more});

test('groups come in the fixed order, only when they have rows; an unknown group lands under Developer; the old split commands are never listed', () => {
  const groups = grouped([binding(1, 'Agent'), binding(2, 'Tabs and windows'), binding(3, 'Something new'), binding(34132, 'Split view'), binding(4, 'Developer')]);
  assert.deepEqual(groups.map(group => [group.title, group.bindings.map(each => each.commandId)]), [['Tabs and windows', [2]], ['Agent', [1]], ['Developer', [3, 4]]]);
});

/** A chord's keycaps as they read, one glyph per cap. */
const caps = (chord: string, isMac: boolean) => shownKeys(chord, isMac).map(key => key.glyph).join(' ');
const press = (code: string, modifiers = '', more: Partial<KeyPress> = {}): KeyPress => ({
  code,
  key: code.replace(/^Key|^Digit/, '').replace('Left', '').replace(/^Control$|^Meta$/, match => match),
  ctrlKey: modifiers.includes('c'),
  altKey: modifiers.includes('a'),
  metaKey: modifiers.includes('m'),
  shiftKey: modifiers.includes('s'),
  repeat: false,
  ...more,
});

test('an acceptable chord is a function key, or Ctrl, Alt or Command with a listed key, written modifiers first in order', () => {
  const on = (key: KeyPress, isMac = true) => recorded(key, isMac);
  assert.deepEqual(on(press('KeyT', 'm')), {kind: 'chord', chord: 'Command+T'});
  assert.deepEqual(on(press('KeyT', 'smac')), {kind: 'chord', chord: 'Ctrl+Alt+Command+Shift+T'});
  assert.deepEqual(on(press('F5')), {kind: 'chord', chord: 'F5'});
  assert.deepEqual(on(press('F12', 's')), {kind: 'chord', chord: 'Shift+F12'});
  assert.deepEqual([on(press('Digit4', 'c')), on(press('ArrowUp', 'a')), on(press('Space', 'c')), on(press('Tab', 'c')), on(press('BracketLeft', 'm'))].map(result => result.kind === 'chord' && result.chord), ['Ctrl+4', 'Alt+Up', 'Ctrl+Space', 'Ctrl+Tab', 'Command+BracketLeft']);
  assert.deepEqual([on(press('Backslash', 'ms')), on(press('Minus', 'ms')), on(press('Comma', 'c')), on(press('PageDown', 'a'))].map(result => result.kind === 'chord' && result.chord), ['Command+Shift+\\', 'Command+Shift+-', 'Ctrl+Comma', 'Alt+PageDown']);
  assert.deepEqual([on(press('KeyT')), on(press('KeyT', 's')), on(press('F13', 'c')), on(press('KeyT', 'm'), false), on(press('NumpadAdd', 'c'))].map(result => result.kind), ['invalid', 'invalid', 'invalid', 'invalid', 'invalid']);
});

test('⇧⌘C is Smart copy; Copy URL keeps copying the clean link and has no key of its own', () => {
  const mac = fallbackBindings(true);
  assert.deepEqual([mac.find(each => each.commandId === 34166)?.shortcut, mac.find(each => each.commandId === 34071)?.shortcut], ['Shift + Command + C', '']);
  assert.deepEqual([titleOf({commandId: 34166}), titleOf({commandId: 34071})], ['Smart copy', 'Copy URL']);
  assert.equal(descriptionOf({commandId: 34071}), 'Copy the page’s link without tracking parameters.');
  assert.match(descriptionOf({commandId: 34166}) ?? '', /quote that links back to it/);
});

test('a chord is written in English whatever the language, and one kept with translated names still resolves', async () => {
  // A catalog that translates every string: nothing of it may reach what is saved.
  Object.assign(globalThis, {chrome: {i18n: {getMessage: () => 'übersetzt'}}});
  try {
    assert.deepEqual([recorded(press('KeyT', 'smac'), true), recorded(press('ArrowUp', 'c'), true), recorded(press('Comma', 'm'), true)], [{kind: 'chord', chord: 'Ctrl+Alt+Command+Shift+T'}, {kind: 'chord', chord: 'Ctrl+Up'}, {kind: 'chord', chord: 'Command+Comma'}]);
    assert.equal(recorded(press('Fn', '', {key: 'Fn'}), true).kind, 'ignore');
    assert.equal(fallbackBindings(true).find(each => each.commandId === 34014)?.serializedShortcut, 'Command+T');
  } finally {
    delete (globalThis as {chrome?: unknown}).chrome;
  }
  // What the recorder wrote before, in each language it could have: read as the chord it meant.
  assert.deepEqual(['Befehl+T', 'コマンド+Shift+上', 'Ctrl+Pfeil nach oben', 'Commande+Point-virgule', '命令+逗号', 'Command+T', ''].map(written), ['Command+T', 'Command+Shift+Up', 'Ctrl+Up', 'Command+Semicolon', 'Command+Comma', 'Command+T', '']);
  assert.deepEqual([caps('Befehl+T', true), caps('コマンド+Shift+上', true), caps('Comando+Barra', false)], ['⌘ T', '⇧ ⌘ ↑', 'Ctrl /']);
  const kept = {commandId: 2, group: 'Tabs and windows', shortcut: '', defaultShortcut: '', serializedShortcut: 'Befehl+T', defaultSerializedShortcut: '', isCustomized: true};
  assert.equal(duplicateOf([kept], 1, 'Command+T'), kept);
  const sent: unknown[] = [];
  await saveShortcut({getKeyboardShortcuts: async () => [], setKeyboardShortcut: async (...call) => void sent.push(call), resetKeyboardShortcut: async () => undefined}, 1, 'Befehl+Pfeil nach oben', false);
  assert.deepEqual(sent, [[1, 'Command+Up', false]]);
});

test('keys are drawn one keycap each: Mac glyphs for modifiers, arrows and editing keys, names for the rest; written forms unchanged', () => {
  const keys = ['BracketLeft', 'BracketRight', 'Left', 'Right', 'Down', 'PageUp', 'PageDown', 'Home', 'End', 'Backspace', 'Delete', 'Tab', 'Space'];
  assert.deepEqual(keys.map(key => caps(`Command+${key}`, true)), ['⌘ [', '⌘ ]', '⌘ ←', '⌘ →', '⌘ ↓', '⌘ Page Up', '⌘ Page Down', '⌘ Home', '⌘ End', '⌘ ⌫', '⌘ ⌦', '⌘ Tab', '⌘ Space']);
  assert.deepEqual(['BracketLeft', 'Left', 'PageUp'].map(key => caps(`Ctrl+${key}`, false)), ['Ctrl [', 'Ctrl ←', 'Ctrl Page Up']);
  assert.equal(written('Command+BracketLeft'), 'Command+BracketLeft');
  assert.equal((recorded(press('BracketLeft', 'm'), true) as {chord: string}).chord, 'Command+BracketLeft');
});

test('while recording, a plain Tab passes, Escape cancels, and modifiers alone and held keys are ignored', () => {
  assert.deepEqual(
    [recorded(press('Tab', '', {key: 'Tab'}), true), recorded(press('Escape', '', {key: 'Escape'}), true), recorded(press('ShiftLeft', 's', {key: 'Shift'}), true), recorded(press('MetaLeft', 'm', {key: 'Meta'}), true), recorded(press('KeyT', 'm', {repeat: true}), true)].map(result => result.kind),
    ['pass', 'cancel', 'ignore', 'ignore', 'ignore'],
  );
  assert.deepEqual([recorded(press('Tab', 's', {key: 'Tab'}), true), recorded(press('Tab', 'c', {key: 'Tab'}), true)].map(result => result.kind), ['pass', 'chord']);
});

function recorder(fails: {suspend?: boolean; resume?: boolean} = {}) {
  const calls: boolean[] = [];
  const toasts: (string | undefined)[][] = [];
  const states: RecorderState[] = [];
  const made = createRecorder({
    suspend: async isSuspended => (calls.push(isSuspended), (isSuspended ? fails.suspend : fails.resume) ? Promise.reject(new Error('The browser said no.')) : undefined),
    toast: (title, description) => void toasts.push(description ? [title, description] : [title]),
    onState: state => void states.push(state),
    isMac: true,
  });
  return {...made, calls, toasts, states};
}

test('recording suspends the browser’s shortcuts, takes a chord, and always resumes', async () => {
  const one = recorder();
  await one.start();
  assert.deepEqual([one.states, one.calls], [['preparing', 'recording'], [true]]);
  assert.deepEqual(one.key(press('KeyK', 'c')), {keep: true, chord: 'Ctrl+K'});
  await one.end();
  assert.deepEqual([one.states, one.calls, one.toasts], [['preparing', 'recording', 'idle'], [true, false], []]);
  await one.end();
  assert.deepEqual(one.calls, [true, false], 'ending twice resumes once');
});

test('an unacceptable chord says why and recording goes on; Escape ends it without a chord; a plain Tab is let through', async () => {
  const one = recorder();
  await one.start();
  assert.deepEqual([one.key(press('KeyT')), one.state(), one.toasts], [{keep: true}, 'recording', [[INVALID_CHORD]]]);
  assert.deepEqual(one.key(press('Tab', '', {key: 'Tab'})), {keep: false});
  assert.deepEqual(one.key(press('Escape', '', {key: 'Escape'})), {keep: true});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([one.state(), one.calls], ['idle', [true, false]]);
});

test('a suspend that fails ends recording with a toast; a resume that fails says so; focus lost while preparing still resumes', async () => {
  const refused = recorder({suspend: true});
  await refused.start();
  assert.deepEqual([refused.state(), refused.toasts, refused.calls], ['idle', [['Couldn’t record shortcut', 'The browser said no.']], [true]]);
  const stuck = recorder({resume: true});
  await stuck.start();
  await stuck.end();
  assert.deepEqual(stuck.toasts, [['Couldn’t resume shortcuts', 'The browser said no.']]);
  const left = recorder();
  const starting = left.start();
  await left.end();
  await starting;
  assert.deepEqual([left.state(), left.calls], ['idle', [true, false]]);
});

test('a duplicate is refused with the other command’s name, and Replace takes the keys', async () => {
  let bindings = [binding(1, 'Agent', 'Command+K', {title: 'Ask Aux'}), binding(2, 'Page', 'Command+P')];
  const calls: unknown[][] = [];
  const api = {getKeyboardShortcuts: async () => bindings, setKeyboardShortcut: async (...call: unknown[]) => (calls.push(call), void (bindings = [binding(1, 'Agent'), binding(2, 'Page', 'Command+K')])), resetKeyboardShortcut: async () => {}};
  assert.equal(duplicateOf(bindings, 2, 'Command+K')?.commandId, 1);
  assert.deepEqual(await saveShortcut(api, 2, 'Command+K', false), {ok: false, description: '“Ask Aux” already uses this shortcut.', canReplace: true});
  assert.deepEqual(calls, []);
  const replaced = await saveShortcut(api, 2, 'Command+K', true);
  assert.deepEqual([calls, replaced.ok && replaced.bindings[1]?.serializedShortcut], [[[2, 'Command+K', true]], 'Command+K']);
});

test('the three failure descriptions, and what an imported file keeps', async () => {
  assert.deepEqual(['Command 34000 conflicts with a macOS shortcut', 'Command 7 conflicts with a browser menu shortcut', 'This shortcut is already used by a browser menu command (Print)', 'Something else.'].map(failureDescription), ['macOS already uses these keys. Choose other keys.', 'A menu item already uses these keys. Choose other keys.', 'A menu item already uses these keys. Choose other keys.', 'Something else.']);
  const api = {getKeyboardShortcuts: async () => [], setKeyboardShortcut: async () => Promise.reject(new Error('Command 9 conflicts with a macOS shortcut')), resetKeyboardShortcut: async () => {}};
  assert.deepEqual(await saveShortcut(api, 9, 'Command+Space', false), {ok: false, description: 'macOS already uses these keys. Choose other keys.', canReplace: false});
  assert.deepEqual(importable([{commandId: 12, chord: 'Ctrl+K'}, {commandId: 34069, chord: 'Ctrl+M'}, {commandId: 1234567, chord: 'Ctrl+J'}, {commandId: '12', chord: 'Ctrl+K'}, {commandId: 13, chord: 'x'.repeat(97)}, {commandId: 14, chord: 5}]), [{commandId: 12, chord: 'Ctrl+K'}]);
});

test('a default never takes keys the user gave another command: an older file leaves the newer command without keys', () => {
  const smartCopy = binding(34166, 'Page', 'Command+Shift+C', {defaultSerializedShortcut: 'Command+Shift+C'});
  const newTab = binding(34014, 'Tabs and windows', 'Command+T', {defaultSerializedShortcut: 'Command+T'});
  // Saved before Smart copy existed: Copy URL cleared and ⇧⌘C given to New tab.
  const older = {'34071': '', '34014': 'Shift+Command+C'};
  assert.equal(defaultUnlessTaken(smartCopy, older), '');
  assert.deepEqual(review([smartCopy, newTab], older).map(row => [row.title, row.now, row.after]), [['Smart copy', 'Command+Shift+C', ''], ['New tab', 'Command+T', 'Shift+Command+C']]);
  // Nothing else holds the keys: the default stands, and the command's own saved keys are not a rival.
  assert.equal(defaultUnlessTaken(smartCopy, {'34014': 'Command+N', '34166': 'Command+Shift+C'}), 'Command+Shift+C');
  assert.equal(defaultUnlessTaken(binding(34071, 'Tabs and windows', '', {defaultSerializedShortcut: ''}), {'34014': ''}), '');
  // Copy URL had ⇧⌘C by default before Smart copy: a file from then that cleared it keeps the keys free, unless
  // Copy URL has other keys now.
  const copyUrl = binding(34071, 'Tabs and windows', '', {defaultSerializedShortcut: ''});
  assert.equal(defaultUnlessTaken(smartCopy, {'34071': ''}, [copyUrl, smartCopy]), '');
  assert.deepEqual(review([copyUrl, smartCopy], {'34071': ''}).map(row => [row.title, row.now, row.after]), [['Smart copy', 'Command+Shift+C', '']]);
  assert.equal(defaultUnlessTaken(smartCopy, {'34071': ''}, [{...copyUrl, serializedShortcut: 'Command+Alt+C'}, smartCopy]), 'Command+Shift+C');
  assert.equal(defaultUnlessTaken(newTab, {'34071': ''}, [copyUrl, newTab]), 'Command+T');
  // A file that leaves a customized command out puts it back at its default, as the browser does.
  assert.deepEqual(review([binding(33002, 'Browsing', 'Command+Y', {defaultSerializedShortcut: 'Command+R', isCustomized: true})], {}).map(row => row.after), ['Command+R']);
});


test('a chord is shown as keycaps, glyphs on a Mac and words elsewhere; the page names its commands', () => {
  assert.deepEqual([caps('Command+Shift+T', true), caps('Alt+Space', true), caps('Ctrl+Alt+Command+Shift+Enter', true), caps('MacCtrl+Up', true), caps('', true)], ['⇧ ⌘ T', '⌥ Space', '⌃ ⌥ ⇧ ⌘ ↩', '⌃ ↑', '']);
  assert.deepEqual([caps('Ctrl+Shift+T', false), caps('Meta+K', false), caps('Super+Option+K', false)], ['Ctrl Shift T', 'Ctrl K', 'Alt Windows K']);
  assert.deepEqual([titleOf({commandId: 34014, title: 'Something else'}), descriptionOf({commandId: 34014}), titleOf({commandId: 99, title: 'From the browser'}), descriptionOf({commandId: 99}), titleOf({commandId: 98})], ['New tab', 'Open the centered URL and search bar.', 'From the browser', undefined, 'Command 98']);
  const fallback = fallbackBindings(false);
  assert.deepEqual([fallback.find(each => each.commandId === 34014)?.shortcut, fallback.find(each => each.commandId === 34069)?.shortcut, fallbackBindings(true).find(each => each.commandId === 34028)?.shortcut], ['Control + T', 'Alt + Space', 'Shift + Command + T']);
});

test('the shortcuts file: its rules, the three refusals, and the review of what would change', () => {
  const bindings = [binding(34014, 'Tabs and windows', 'Command+T', {defaultSerializedShortcut: 'Command+T'}), binding(33002, 'Browsing', 'Command+Y', {defaultSerializedShortcut: 'Command+R', isCustomized: true}), binding(34069, 'Agent', 'Alt+Space', {defaultSerializedShortcut: 'Alt+Space'})];
  const file = {format: 'aux-shortcuts', version: 1, platform: 'mac', mappings: {'34014': 'Command+N', '33002': ''}};
  assert.deepEqual([isShortcutsFile(file), isShortcutsFile({...file, extra: 1}), isShortcutsFile({...file, mappings: {'34069': 'Alt+M'}}), isShortcutsFile({...file, mappings: {'0123': 'x'}}), isShortcutsFile({...file, platform: 'win'}), isShortcutsFile({...file, mappings: {'12': 'x'.repeat(97)}})], [true, false, false, false, false, false]);
  assert.deepEqual(importedMappings(JSON.stringify(file), 100, bindings), file.mappings);
  assert.throws(() => importedMappings(JSON.stringify(file), 64 * 1024 + 1, bindings), /smaller than 64 KiB/);
  assert.throws(() => importedMappings('{"nope": true}', 20, bindings), /not a supported Aux browser shortcuts file/);
  assert.throws(() => importedMappings(JSON.stringify({...file, mappings: {'777': 'Ctrl+K'}}), 100, bindings), /unavailable in this build/);
  assert.deepEqual(review(bindings, file.mappings).map(row => [row.title, row.now, row.after]), [['New tab', 'Command+T', 'Command+N'], ['Reload', 'Command+Y', '']]);
  assert.deepEqual([review(bindings, 'reset').map(row => [row.title, row.after]), reviewSummary(review(bindings, 'reset')), reviewSummary([]), reviewSummary(review(bindings, file.mappings))], [[['Reload', 'Command+R']], '1 shortcut will change', 'No changes', '2 shortcuts will change']);
  assert.ok(exportedShortcuts(file as never).endsWith('}\n'));
});

// ---- Memory

const MEMORY: MemorySettings = {enabled: true, episodicRetentionDays: 0, dreamingMinHours: 24, dreamingMinSessions: 5, nightly: false, nightlyHour: 3, model: 'auto'};

test('with memories off only the first row shows; the hour row needs overnight tidying', () => {
  assert.deepEqual([shownRows({...MEMORY, enabled: false, nightly: true}), shownRows(MEMORY), shownRows({...MEMORY, nightly: true})],
    [['enabled'], ['enabled', 'retention', 'nightly', 'model'], ['enabled', 'retention', 'nightly', 'nightlyHour', 'model']]);
  assert.deepEqual(hours('en-US').map(hour => hour.label).filter((_, index) => index % 6 === 0), ['12:00 AM', '6:00 AM', '12:00 PM', '6:00 PM']);
});

test('the index row: title, description, button and bar for each phase, and how often it is asked', () => {
  const view = (status: IndexStatus) => indexView({status}, () => '5 minutes ago');
  assert.deepEqual(indexView(undefined, String), {title: undefined});
  assert.deepEqual(indexView({error: 'The daemon is busy.'}, String), {title: 'Index status unavailable', description: 'The daemon is busy.', button: 'ask-again'});
  assert.deepEqual(view({phase: 'idle'}), {title: 'Setting up memory', button: 'rebuild'});
  assert.deepEqual(view({phase: 'indexing'}), {title: 'Setting up memory'});
  assert.deepEqual(view({phase: 'indexing', processedChunks: 1, totalChunks: 3, processedFiles: 9, totalFiles: 10}), {title: 'Setting up memory (33%)', progress: {value: 1, max: 3, label: 'Memory indexing progress'}});
  assert.deepEqual(view({phase: 'preparing', processedFiles: 9, totalFiles: 10}).title, 'Setting up memory (90%)');
  assert.deepEqual(view({phase: 'downloading', downloadedBytes: 512, totalDownloadBytes: 1024}), {title: 'Downloading engines (50%)', progress: {value: 512, max: 1024, label: 'Memory engine download progress'}});
  assert.deepEqual(view({phase: 'ready', updatedAt: 1, indexedChunks: 12345}), {title: 'Running normal', description: 'Last updated at 5 minutes ago, 12,345 chunks', button: 'rebuild', progress: {value: 1, max: 1, label: 'Memory indexing progress'}});
  assert.equal(view({phase: 'ready', indexedChunks: 7}).description, '7 chunks');
  assert.deepEqual([view({phase: 'error', errorKind: 'download'}), view({phase: 'error'})].map(each => [each.description, each.button]), [['Check your internet connection and try the download again.', 'retry-rebuild'], ['The memory index needs attention.', 'retry-rebuild']]);
  assert.deepEqual([percent({value: 999, max: 1000}), percent({value: 5, max: 4}), percent({value: -1, max: 4})], [99, 100, 0]);
  assert.deepEqual([indexPollMs({status: {phase: 'indexing'}}), indexPollMs({status: {phase: 'downloading'}}), indexPollMs({status: {phase: 'ready'}}), indexPollMs({error: 'x'}), indexPollMs(undefined)], [1_000, 1_000, 10_000, 10_000, 10_000]);
});

// ---- Archived chats

test('twenty chats to a page; the twenty-first only says there is a next one; an empty later page goes back to the first', () => {
  const chats = (count: number) => Array.from({length: count}, (_, index) => ({id: `c${index}`}));
  assert.deepEqual(requestFor(4, 3), {accountId: 4, archived: 'only', cursor: 40, limit: 21});
  assert.deepEqual([pageOf(chats(21), 1).chats.length, pageOf(chats(21), 1).hasNext, pageOf(chats(20), 1).hasNext, pageOf(chats(20), 1).showsControls, pageOf(chats(3), 2).showsControls], [20, true, false, false, true]);
  assert.deepEqual([pageOf([], 3).goesToFirst, pageOf([], 1).goesToFirst], [true, false]);
  assert.deepEqual(['page=3', 'page=0', 'page=x', ''].map(query => pageNumber(new URLSearchParams(query))), [3, 1, 1, 1]);
});

test('a chat’s age is short', () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  assert.deepEqual(['2026-11-12T11:59:40Z', '2026-11-12T11:55:00Z', '2026-11-12T10:00:00Z', '2026-11-09T12:00:00Z', '2026-10-28T12:00:00Z', '2026-08-01T12:00:00Z', '2024-11-01T12:00:00Z'].map(at => shortAge(at, now)), ['now', '5m', '2h', '3d', '2w', '3mo', '2y']);
});

test('a preview is plain text, cut at a hundred characters', () => {
  assert.equal(plainPreview('## Plan\n\n- **Book** the [train](https://example.com) with `code`\n> quoted'), 'Plan Book the train with code quoted');
  assert.equal([...plainPreview('é'.repeat(300))].length, 100);
  assert.equal(plainPreview('Memory search returned exactly:\n\n> 1. episodic\n>> - nested\nKept: "1. users" mid-line'), 'Memory search returned exactly: episodic nested Kept: "1. users" mid-line');
});

// ---- Projects

test('Projects split by archivedAt, each most recently active first; the date is long, a dash, or nothing', () => {
  const projects = [{id: 'a', name: 'A', updatedAt: '2026-01-01'}, {id: 'b', name: 'B', lastActiveAt: '2026-03-01', updatedAt: '2025-01-01'}, {id: 'c', name: 'C', lastActiveAt: '2026-02-01', archivedAt: '2026-02-02'}, {id: 'd', name: 'D', archivedAt: '2026-05-01', updatedAt: '2026-05-01'}];
  const {active, archived} = split(projects);
  assert.deepEqual([active.map(project => project.id), archived.map(project => project.id)], [['b', 'a'], ['d', 'c']]);
  assert.deepEqual([dateLabel({id: 'x', name: 'X', lastActiveAt: '2026-03-01T12:00:00Z'}, 'en-US'), dateLabel({id: 'x', name: 'X', updatedAt: 'not a date'}), dateLabel({id: 'x', name: 'X'})], ['March 1, 2026', '—', '']);
});

test('an active Project is archived and an archived one deleted, each after its own question', () => {
  assert.deepEqual([confirmation({id: 'a', name: 'Atlas'}), confirmation({id: 'a', name: 'Atlas', archivedAt: 1}), confirmation({id: 'a', name: 'Atlas'}, 'delete')].map(each => [each.title, each.action, each.procedure, each.failure]), [['Archive Atlas?', 'Archive', 'projects.archive', 'Failed to archive Project.'], ['Delete Atlas?', 'Delete', 'projects.delete', 'Failed to delete Project.'], ['Delete Atlas?', 'Delete', 'projects.delete', 'Failed to delete Project.']]);
  assert.deepEqual([actionsOf({id: 'a', name: 'Atlas'}), actionsOf({id: 'a', name: 'Atlas', archivedAt: 1})], [['archive', 'delete'], ['delete']], 'an active Project can be deleted without archiving it first');
});

// ---- Spaces

test('Spaces sign-in summaries and move choices follow groupKey peers in browser order', () => {
  const space = (spaceId: string, groupKey: string, name: string, more: Partial<ListedSpace> = {}): ListedSpace => ({
    spaceId, groupKey, name, icon: '', isolated: groupKey !== 'default', sync: true, complete: true, pins: 0, tabs: 0, bookmarks: 0, ...more,
  });
  const personal = space('s1', 'default', 'Personal', {bookmarks: 734});
  const work = space('s2', 'default', 'Work');
  const school = space('s3', 'g-school', 'School', {sync: false});
  const all = [personal, work, school];
  assert.deepEqual(
    [describeSpace(personal, all), describeSpace(work, all), describeSpace(school, all)],
    ['734 bookmarks · Shares sign-ins with Work', 'Empty · Shares sign-ins with Personal', 'Empty · Own sign-ins · On this Mac only'],
  );
  assert.deepEqual(signInChoices(personal, all), {canSeparate: true, otherGroups: [{groupKey: 'g-school', name: 'School', members: [school]}]});
  assert.deepEqual(signInChoices(school, all), {canSeparate: false, otherGroups: [{groupKey: 'default', name: 'Personal', members: [personal, work]}]});
});
