// Developers and Security & Privacy: the acceptance lists of settings-developers.md and settings-privacy.md.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cliAction, isCliButtonOff, isSkillItemOff, mcpConfig, remoteBox, remotePollMs, remoteSwitch, foundAgents, shownRemote, skillToast, untilRemoteConnected, updateLine, type Cli, type RemoteStatus} from './developers.ts';
import {CATALOGUE, FIRST_LISTS} from '../../platform/filter-lists.ts';
import {adblockStatus, canDelete, controlsCookies, cookieDetail, customFilters, filterLines, filterOffer, hasListFailed, historyDetail, isBusy, isFilterUrl, isReady, listEdit, offered, removal, updateToast, withCustomFilter, withoutCustomFilter, type AdblockState} from './privacy.ts';

// ---- Developers

const cli = (more: Partial<Cli> = {}): Cli => ({installed: true, updateAvailable: false, currentVersion: '1.2.0', latestVersion: '1.3.0', platform: 'darwin-arm64', ...more});

test('the main button’s three labels and its confirmations; a first install asks nothing', () => {
  assert.deepEqual([cliAction(undefined), cliAction(cli({installed: false}))].map(action => [action.label, action.confirm]), [['Install', undefined], ['Install', undefined]]);
  assert.deepEqual(cliAction(cli({updateAvailable: true})), {label: 'Update', confirm: {title: 'Update Aux CLI?', description: 'This will update Aux CLI from 1.2.0 to 1.3.0.', action: 'Update'}, done: 'Aux CLI updated.'});
  assert.deepEqual([cliAction(cli()).label, cliAction(cli()).confirm?.title, cliAction(cli()).done], ['Reinstall', 'Reinstall Aux CLI?', 'Aux CLI installed.']);
  assert.deepEqual([isCliButtonOff(undefined, false), isCliButtonOff(cli(), true), isCliButtonOff(cli({platform: null}), false), isCliButtonOff(cli(), false)], [true, true, true, false]);
  assert.deepEqual([updateLine(cli({updateAvailable: true})), updateLine(cli())], ['Aux CLI 1.3.0 is available.', undefined]);
});

test('each skill item’s enabling rule, and the "general" result’s two toasts', () => {
  const state = {cli: cli(), isInstalling: false, found: ['codex', 'cursor']};
  assert.deepEqual(['general', 'codex', 'claude-code', 'cursor', 'opencode'].map(id => isSkillItemOff(id, state)), [false, false, true, false, true]);
  assert.deepEqual([isSkillItemOff('general', {...state, cli: undefined}), isSkillItemOff('general', {...state, cli: cli({installed: false})}), isSkillItemOff('codex', {...state, isInstalling: true}), isSkillItemOff('codex', {...state, found: undefined})], [true, true, true, true]);
  const agent = (id: string, installed: boolean) => ({id, installed, dir: {config: null, skills: null}, skill: {installed: false, path: ''}});
  assert.deepEqual(foundAgents({agents: [agent('codex', false), agent('claude-code', true), agent('cursor', true)], general: agent('general', true)}), ['claude-code', 'cursor']);
  assert.deepEqual([foundAgents(undefined), foundAgents({})], [[], []]);
  const warning = {kind: 'warning' as const, title: 'Skill installed to Cursor.', description: 'Could not write to Claude Code (/x): no permission to write there.'};
  assert.deepEqual([skillToast('general', {toast: warning}), skillToast('general', undefined), skillToast('claude-code', {})], [warning, {kind: 'success', title: 'Skill installed to all available agents.'}, {kind: 'success', title: 'Skill installed to Claude Code'}]);
});

test('the MCP dialog’s JSON uses the CLI’s real path when it is known', () => {
  assert.deepEqual([JSON.parse(mcpConfig(cli({commandPath: '/Applications/Aux.app/Contents/Resources/aux'}))), JSON.parse(mcpConfig(undefined))], [{mcpServers: {aux: {command: '/Applications/Aux.app/Contents/Resources/aux', args: ['mcp']}}}, {mcpServers: {aux: {command: 'aux', args: ['mcp']}}}]);
});

test('Remote Control: the three switch states, the status box’s contents by link and by paired devices, the polling rates', () => {
  assert.deepEqual(remoteSwitch({status: 'disabled'}, false), {isOn: false, isDisabled: false, tooltip: 'Enable this to start browser tasks on this Mac from another device.'});
  // Signed out it still turns on: `local` pairs devices with this Mac alone.
  assert.deepEqual(['local', 'connecting', 'connected', 'errored'].map(status => remoteSwitch({status: status as 'connected'}, false).isOn), [true, true, true, true]);
  // SET-9: a poll asked before the change's reply (numbered 0) never puts the old state back; one asked after it does show.
  const on = {status: 'connecting' as const}, off = {status: 'disabled' as const};
  assert.deepEqual([shownRemote({status: off, at: 0}, {status: on, at: 1}), shownRemote({status: {status: 'connected'}, at: 1}, {status: on, at: 1}), shownRemote({status: off, at: 0}, undefined), shownRemote(undefined, {status: on, at: 1})],
    [on, {status: 'connected'}, off, on]);
  assert.deepEqual([remoteSwitch(undefined, false).isDisabled, remoteSwitch({status: 'connected'}, true).isDisabled], [true, true]);
  const direct = {available: true, enrolled: true, listening: true}, connected = {status: 'connected' as const, deviceName: 'Studio', direct};
  assert.deepEqual([remoteBox({status: 'disabled'}), remoteBox({status: 'connecting'}), remoteBox(connected, 1), remoteBox({status: 'errored', error: 'Relay unreachable.'}), remoteBox(undefined)], [undefined, {line: 'Connecting…'}, {line: 'Ready for remote sessions · Studio', command: `aux exec --host 'Studio' "Your task"`}, {line: 'Error', error: 'Relay unreachable.'}, undefined]);
  // Connected serves nobody until a device is paired, and cannot pair without the signed app: the box says which.
  assert.deepEqual([remoteBox(connected, 0), remoteBox(connected), remoteBox({...connected, direct: {...direct, available: false}}, 0), remoteBox({status: 'connected'}, 1)],
    [{line: 'No device is paired with this Mac yet. Pair one to start remote sessions.'}, {line: 'Connecting…'}, {line: 'Private pairing is available in the signed Mac app.'}, {line: 'Private pairing is available in the signed Mac app.'}]);
  const local = {status: 'local' as const, deviceName: 'Studio', direct: {available: true, enrolled: false, local: true, listening: true}};
  assert.deepEqual([remoteBox(local, 0), remoteBox(local, 1), remotePollMs({...local, direct: {...local.direct, listening: false}})],
    [{line: 'No device is paired with this Mac yet. Pair one on your network to start remote sessions.'}, {line: 'Ready for remote sessions on your network · Studio', command: `aux exec --host 'Studio' "Your task"`}, 1_000]);
  assert.equal(remoteSwitch(connected, false).tooltip, 'Only devices you pair with this Mac can start a session on it.');
  assert.deepEqual([remotePollMs({status: 'connecting'}), remotePollMs(connected), remotePollMs({...connected, direct: {...direct, listening: false}}), remotePollMs(undefined)], [1_000, 5_000, 1_000, 5_000]);
});

// ---- Security & Privacy

test('a step that needs this Mac on the relay waits for the link to open, and fails at once on a status waiting won’t change', async () => {
  const answers = (...statuses: RemoteStatus[]) => () => Promise.resolve(statuses.length > 1 ? statuses.shift()! : statuses[0]!);
  const connected: RemoteStatus = {status: 'connected', deviceName: 'Studio', direct: {available: true, enrolled: true, listening: true}};
  // enable answers while the link still connects: the wait asks again until it is connected.
  assert.equal(await untilRemoteConnected(answers({status: 'connecting'}, {status: 'connecting'}, connected)), connected);
  // Pairing also needs this Mac's pairing scope (enrolled), which a connected status without custody lacks.
  await assert.rejects(untilRemoteConnected(answers({status: 'connected', direct: {available: false, enrolled: false, listening: false}}), remote => remote.direct?.enrolled === true, 0), /couldn’t connect/);
  for (const settled of [{status: 'errored', error: 'Turn Remote Control off on another device first (at most 10).'}, {status: 'disabled', error: 'Sign in to Aux on this Mac to use Remote Control.'}, {status: 'local', error: 'Signed out.'}] as RemoteStatus[])
    await assert.rejects(untilRemoteConnected(answers(settled)), {message: settled.error});
  await assert.rejects(untilRemoteConnected(answers({status: 'connecting'}), undefined, 0), /couldn’t connect this Mac/);
});

test('the delete dialog: Delete needs a period and an item; `since` for each period; Site storage is its six kinds', () => {
  const NOW = 100_000_000;
  assert.deepEqual([canDelete(undefined, ['history'], false, true), canDelete('all', [], false, true), canDelete('all', ['history'], true, true), canDelete('all', ['history'], false, false), canDelete('15m', ['cache'], false, true)], [false, false, false, false, true]);
  assert.deepEqual((['all', '15m', '30m', '24h', '7d', '4w'] as const).map(period => removal(period, ['history'], NOW)[0]), [{}, {since: NOW - 900_000}, {since: NOW - 1_800_000}, {since: NOW - 86_400_000}, {since: NOW - 604_800_000}, {since: NOW - 2_419_200_000}]);
  assert.deepEqual(removal('all', ['storage', 'history'], NOW)[1], {history: true, cacheStorage: true, fileSystems: true, indexedDB: true, localStorage: true, serviceWorkers: true, webSQL: true});
});

test('the three detail texts', () => {
  assert.deepEqual([historyDetail([]), historyDetail(['https://www.example.com/a', 'https://example.com/b']), historyDetail(['https://a.example/', 'https://b.example/', 'not a url']), cookieDetail([]), cookieDetail(['.example.com', 'example.com', 'other.example'])], ['No browsing history', 'From example.com', 'From 2 sites', 'No site data', 'From 2 sites']);
});

const state = (more: Partial<AdblockState> = {}): AdblockState => ({available: true, stateLoaded: true, enabled: true, compiling: false, activeUpdateJobIds: [], overLimitCount: 0, ...more});
const list = (more: object = {}) => ({id: 'l1', url: 'https://lists.example/easy.txt', name: 'Easy', enabled: true, lastSuccessfulCheckMs: 0, ...more});

test('the ad blocker’s eight status texts, in their order of precedence', () => {
  const since = () => '5 minutes ago';
  assert.deepEqual(
    [adblockStatus(undefined, undefined, since), adblockStatus(state({available: false, stateLoaded: false}), [], since), adblockStatus(state({stateLoaded: false, compiling: true}), [], since), adblockStatus(state({compiling: true, activeUpdateJobIds: ['j']}), [], since), adblockStatus(state({activeUpdateJobIds: ['j'], enabled: false}), [], since), adblockStatus(state({enabled: false}), [list()], since), adblockStatus(state(), [], since), adblockStatus(state(), [list({lastSuccessfulCheckMs: 5})], since), adblockStatus(state(), [list()], since)],
    ['Loading…', 'The ad blocker needs a newer version of Aux.', 'Starting…', 'Applying filters…', 'Updating filters…', 'Browse with more privacy and fewer distractions.', 'No filter lists yet', 'Last updated 5 minutes ago', 'Not updated yet'],
  );
  assert.deepEqual([isReady(state(), false), isReady(state(), true), isReady(state({stateLoaded: false}), false), isReady(undefined, false), isBusy(state(), false), isBusy(state({compiling: true}), false), isBusy(state({activeUpdateJobIds: ['j']}), false), isBusy(state(), true)], [true, false, false, false, false, true, true, true]);
});

test('the filter count and the over-limit line, singular and plural', () => {
  assert.deepEqual([filterLines(undefined, 0, 0), filterLines([list()], 0, 0), filterLines([list()], 2, 1), filterLines([], 0, 12)], [['Loading…'], ['1 filter configured'], ['3 filters configured', 'One rule isn’t applied: it’s past the ad blocker’s limit.'], ['0 filters configured', '12 rules aren’t applied: they’re past the ad blocker’s limit.']]);
});

test('editing a list: unchanged does nothing; renamed removes then adds; a new address adds before removing', () => {
  assert.deepEqual([listEdit(list(), {url: 'https://lists.example/easy.txt', name: 'Easy'}), listEdit(list(), {url: 'https://lists.example/easy.txt', name: 'Easier'}), listEdit(list(), {url: 'https://lists.example/new.txt', name: 'Easy'})], [[], [['remove', 'l1'], ['add', {url: 'https://lists.example/easy.txt', name: 'Easier'}]], [['add', {url: 'https://lists.example/new.txt', name: 'Easy'}], ['remove', 'l1']]]);
  assert.deepEqual(['https://x.y/list.txt', 'http://x.y/list.txt', 'x.y/list.txt', '', 'http://localhost:8080/list.txt', 'http://192.168.1.4/list.txt'].map(isFilterUrl), [true, false, false, false, true, true]);
});

test('custom rules: a filter is replaced in place, a new one appended, the whole text written, and 4 MiB refused', () => {
  const text = '! Title: Mine\n||ads.example^\n##.banner\n\n! Title: Work\n||tracker.example^';
  assert.deepEqual(customFilters(text), [{name: 'Mine', rules: '||ads.example^\n##.banner'}, {name: 'Work', rules: '||tracker.example^'}]);
  assert.equal(withCustomFilter(text, {name: 'Mine too', rules: '||other.example^'}, 0), '! Title: Mine too\n||other.example^\n\n! Title: Work\n||tracker.example^');
  assert.equal(withCustomFilter(text, {name: 'New', rules: '##.popup'}), `${text}\n\n! Title: New\n##.popup`);
  assert.equal(withoutCustomFilter(text, 0), '! Title: Work\n||tracker.example^');
  assert.equal(withCustomFilter('', {name: 'First', rules: '##.x'}), '! Title: First\n##.x');
  assert.throws(() => withCustomFilter(text, {name: 'Huge', rules: 'x'.repeat(4 * 1024 * 1024)}), /Your rules exceed the 4 MiB limit\./);
  // A name another filter has is refused, as Remove takes a filter by its name; the one being edited keeps its own.
  assert.throws(() => withCustomFilter(text, {name: 'Work', rules: '##.x'}), /A filter named “Work” already exists\./);
  assert.throws(() => withCustomFilter(text, {name: 'Work', rules: '##.x'}, 0), /already exists/);
  assert.equal(withCustomFilter(text, {name: 'Work', rules: '##.y'}, 1), '! Title: Mine\n||ads.example^\n##.banner\n\n! Title: Work\n##.y');
  // Two saved filters that already share a name: one Remove takes only the one chosen.
  const twins = '! Title: Same\n##.a\n\n! Title: Same\n##.b';
  assert.equal(withoutCustomFilter(twins, 1), '! Title: Same\n##.a');
});

test('one toast per update job, of the right kind; the cookie select follows who controls the setting', () => {
  assert.deepEqual([updateToast({status: 'succeeded'}), updateToast({status: 'partiallyFailed'}), updateToast({status: 'failed'}), updateToast({status: 'failed', error: 'No network.'}), updateToast({})].map(toast => toast.title), ['Updated', 'Some filter lists couldn’t update', 'Filter update failed', 'No network.', 'Couldn’t update the ad blocker']);
  assert.deepEqual(['controlled_by_this_extension', 'controllable_by_this_extension', 'controlled_by_other_extensions', 'not_controllable', undefined].map(controlsCookies), [true, true, false, false, false]);
});

test('the Manage filters row: how far along the lists still downloading are; the first lists offered to an empty blocker; Retry where they did not arrive', () => {
  const fetched = (more: object = {}) => list({lastSuccessfulCheckMs: 5, ...more});
  assert.deepEqual([filterLines([fetched(), fetched({status: 'compiling'}), list({status: 'downloading'}), list({status: 'queued'})], 0, 0), filterLines([fetched(), fetched({status: 'compiling'})], 0, 0)], [['Downloaded 2 of 4 lists…'], ['2 filters configured']]);
  assert.deepEqual([list({status: 'error'}), fetched({status: 'error'}), list({status: 'idle'}), fetched({status: 'idle'}), list({status: 'queued'}), fetched()].map(hasListFailed), [true, true, true, false, false, false], 'a failed update, or a list that never arrived');
  assert.deepEqual(
    [filterOffer(undefined, '', false), filterOffer([], undefined, false), filterOffer([], '', false), filterOffer([], '\n', false), filterOffer([], '||ads.example^', false), filterOffer([fetched()], '', false)],
    [undefined, undefined, {action: 'add', label: 'Add recommended lists'}, {action: 'add', label: 'Add recommended lists'}, undefined, undefined],
    'the first lists: no lists and no rules, the one rule (platform/filter-lists.ts)',
  );
  assert.deepEqual(
    [filterOffer([fetched(), list({status: 'error'})], '', false), filterOffer([list(), list({status: 'error'})], '', false), filterOffer([list({status: 'error'}), list({status: 'downloading'})], '', true), filterOffer([fetched()], '', true)],
    [{action: 'retry', label: 'Retry', failure: 'One list couldn’t download.'}, {action: 'retry', label: 'Retry', failure: '2 lists couldn’t download.'}, undefined, {action: 'add', label: 'Retry', failure: 'Couldn’t add the recommended lists.'}],
    'nothing is offered while lists are on their way',
  );
});

test('Configure offers the catalogue’s lists not yet in use, found by name or by a regional list’s language', () => {
  const inUse = [list({url: FIRST_LISTS[0]!.url})];
  assert.deepEqual([offered(CATALOGUE.recommended, inUse, () => true).length, offered(CATALOGUE.recommended, undefined, () => true).length, offered(CATALOGUE.regional, inUse, each => each.language === 'fr').map(each => each.title)], [CATALOGUE.recommended.length - 1, CATALOGUE.recommended.length, ['Liste FR']]);
});
