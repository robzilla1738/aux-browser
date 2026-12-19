// `Aux.browserSetting`: the agent's settings tool reaching the browser's settings through Settings' own calls, and nothing else.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BROWSER_SETTINGS, PAGE_STORAGE_KEYS} from '../../../shared/browser-settings.ts';
import {FINAL_CONFIRM_KEY, REMEMBER_MODE_KEY} from '../chat/composer/access.ts';
import {ANNOUNCEMENTS_KEY} from '../chat/view/announcements.ts';
import {MODE_KEY} from '../newtab/editor.ts';
import {NEW_TAB_MODE_KEY} from '../settings/pages/general.ts';
import {browserSettingCommand} from './browser-settings.ts';
import {createLease} from './lease.ts';
import {counter} from './testing/fakes.ts';

const setup = () => {
  const stored: Record<string, unknown> = {}, page: Record<string, unknown> = {}, calls: unknown[][] = [];
  const preferences = {
    quit: true,
    getConfirmToQuitEnabled() { return Promise.resolve(this.quit); },
    setConfirmToQuitEnabled(value: boolean) { calls.push(['setConfirmToQuitEnabled', value]); this.quit = value; return Promise.resolve(); },
    commitCommand() { calls.push(['commitCommand']); },
  };
  const run = browserSettingCommand({apis: {preferences, miniPopup: undefined, adblock: undefined},
    storage: {get: async key => (key in stored ? {[key]: stored[key]} : {}), set: async items => void Object.assign(stored, items)},
    pageStorage: {get: async key => ({[key]: page[key] ?? null}), set: async items => void Object.assign(page, items)}, lease: createLease({uuid: counter(), isServiceWorker: true})});
  return {run: (params: Record<string, unknown>) => run(params, {} as never), stored, page, calls};
};

test('a listed getter and setter run on their API, bound to it', async () => {
  const {run, calls} = setup();
  assert.deepEqual(await run({api: 'preferences', method: 'getConfirmToQuitEnabled'}), {value: true});
  await run({api: 'preferences', method: 'setConfirmToQuitEnabled', args: [false]});
  assert.deepEqual(await run({api: 'preferences', method: 'getConfirmToQuitEnabled'}), {value: false});
  assert.deepEqual(calls, [['setConfirmToQuitEnabled', false]]);
});

test('the screenshot style Settings keeps is one the agent reads and changes, a field at a time', async () => {
  const {run, calls} = setup();
  assert.ok(BROWSER_SETTINGS.some(setting => setting.key === 'browser.screenshotStyle' && setting.get === 'getScreenshotStyle' && setting.set === 'setScreenshotStyle'));
  await assert.rejects(run({api: 'preferences', method: 'getScreenshotStyle'}), /This browser has no preferences.getScreenshotStyle/, 'listed, so only the browser can lack it');
  assert.deepEqual(calls, []);
});

test('a call no setting names, an API the browser lacks and an unlisted storage key are refused', async () => {
  const {run, calls} = setup();
  await assert.rejects(run({api: 'preferences', method: 'commitCommand'}), /not a browser setting Aux offers/);
  await assert.rejects(run({api: 'miniPopup', method: 'getEnabled'}), /This browser has no miniPopup.getEnabled/);
  await assert.rejects(run({api: 'storage', key: 'aux.somethingElse'}), /not a setting Aux keeps/);
  assert.deepEqual(calls, []);
});

test('a profile storage setting is read and written under its own key', async () => {
  const {run, stored} = setup();
  assert.deepEqual(await run({api: 'storage', key: 'aux.capture.enabled.v2'}), {value: null});
  await run({api: 'storage', key: 'aux.capture.enabled.v2', value: false});
  assert.equal(stored['aux.capture.enabled.v2'], false);
});

test('a setting kept in the extension\'s local storage goes through the offscreen page, as text, under its own key only', async () => {
  const {run, page, stored} = setup();
  assert.deepEqual(await run({api: 'pageStorage', key: 'aux.new-tab.omnibox-mode.v2'}), {value: null});
  assert.deepEqual(await run({api: 'pageStorage', key: 'aux.new-tab.omnibox-mode.v2', value: 'ask'}), {value: 'ask'});
  assert.deepEqual([page, stored], [{'aux.new-tab.omnibox-mode.v2': 'ask'}, {}]);
  await assert.rejects(run({api: 'pageStorage', key: 'theme', value: 'dark'}), /not a setting Aux keeps/);
  await assert.rejects(run({api: 'pageStorage', key: 'aux.capture.enabled.v2'}), /not a setting Aux keeps/, 'a profile key is not a page key');
  await assert.rejects(run({api: 'pageStorage', key: 'aux.remember-permission-mode.v1', value: true}), /kept as text/);
});

test('Slipstream uses native settings across Spaces and never stale per-page storage', async () => {
  const {run} = setup();
  for (const [key, method] of [['browser.slipstreamEnabled', 'setSlipstreamEnabled'], ['browser.slipstreamShortcut', 'setSlipstreamShortcut']]) {
    assert.ok(BROWSER_SETTINGS.some(entry => entry.key === key && entry.api === 'miniPopup' && entry.set === method));
  }
  await assert.rejects(run({api: 'pageStorage', key: 'aux.slipstream.enabled.v1', value: '1'}), /not a setting Aux keeps/);
});

test('every kept setting is under the key its page reads', () => {
  const terminal = ['aux.code.terminal.font.v1', 'aux.code.terminal.font-size.v1', 'aux.code.terminal.line-height.v1', 'aux.code.terminal.cursor.v1', 'aux.code.terminal.cursor-blink.v1'];
  const details = ['work', 'time', 'ttft', 'speed', 'tokens', 'cost', 'copy', 'readAloud', 'widget', 'pin', 'exclude', 'memory'].map(key => `aux.chat.details.${key}.v1`);
  assert.deepEqual([...PAGE_STORAGE_KEYS].sort(), [ANNOUNCEMENTS_KEY, MODE_KEY, REMEMBER_MODE_KEY, 'aux.chat.width.v2', 'aux.chat.lineHeight.v1', 'aux.chat.visibility-mode.v1', ...details, 'aux.code.wrap-lines.v1', 'aux.new-tab.hints.v1', ...terminal].sort());
  assert.equal(NEW_TAB_MODE_KEY, MODE_KEY);
  assert.equal(BROWSER_SETTINGS.find(setting => setting.key === 'browser.askBeforeActing')?.get, FINAL_CONFIRM_KEY);
});

test('the agent switching an experiment tells the worker, as a switch in Settings does', async () => {
  const told: string[] = [];
  const preferences = {ghost: true, setExperimentGhostTabs(value: boolean) { this.ghost = value; return Promise.resolve(); }, getExperimentGhostTabs() { return Promise.resolve(this.ghost); }};
  const run = browserSettingCommand({apis: {preferences, miniPopup: undefined, adblock: undefined},
    storage: {get: async () => ({}), set: async () => {}}, pageStorage: {get: async () => ({}), set: async () => {}},
    lease: createLease({uuid: counter(), isServiceWorker: true}), called: async method => void told.push(method)});
  assert.ok(BROWSER_SETTINGS.some(setting => setting.key === 'browser.experimentGhostTabs' && setting.section === 'Experiments'));
  await run({api: 'preferences', method: 'setExperimentGhostTabs', args: [false]}, {} as never);
  assert.deepEqual([preferences.ghost, told], [false, ['setExperimentGhostTabs']]);
});
