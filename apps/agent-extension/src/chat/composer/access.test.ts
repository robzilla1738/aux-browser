// Composer acceptance item 12, and the model menu's list.
import {carriesPictures} from './attachments.ts';
import {fastModeState, offeredModels} from './models.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readdirSync, readFileSync} from 'node:fs';
import {FINAL_CONFIRM_KEY, finalConfirmHint, isFinalConfirmLocked, REMEMBER_MODE_KEY, savedAccessFields, sharedStorage, withFinalConfirm, withMode} from './access.ts';
import {hasHiddenModels, modelGroups, readPreferences, thinkingOf, toggled, toggledVisibility, type ModelPreferences} from './models.ts';

test('guard turns Final confirm on, read-only turns it off and locks it, full access leaves it', () => {
  const free = {mode: 'full-access', finalConfirm: false} as const;
  assert.deepEqual([withMode(free, 'guard'), withMode({...free, finalConfirm: true}, 'read-only'), withMode({mode: 'guard', finalConfirm: true}, 'full-access'), withMode(free, 'full-access')], [{mode: 'guard', finalConfirm: true}, {mode: 'read-only', finalConfirm: false}, {mode: 'full-access', finalConfirm: true}, free]);
  const readOnly = {mode: 'read-only', finalConfirm: false} as const;
  assert.deepEqual([isFinalConfirmLocked(readOnly), withFinalConfirm(readOnly, true), withFinalConfirm(free, true), finalConfirmHint(readOnly), finalConfirmHint(free)], [true, readOnly, {mode: 'full-access', finalConfirm: true}, 'Read only cannot take actions, so Final confirm is off.', 'Ask before actions like send, pay, delete, or submit.']);
});

const row = (provider: string, id: string, name: string, more: Record<string, unknown> = {}) => ({id, name, provider, reasoning: true, contextWindow: 200_000, maxTokens: 64_000, availableThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true, isCustom: false, ...more});
const available = [row('anthropic', 'a1', 'Alpha One'), row('anthropic', 'a2', 'Alpha Two'), row('openai', 'b1', 'Beta One')];
const none = {favorites: [], hidden: [], shown: []};
const titles = (groups: ReturnType<typeof modelGroups>) => groups.map(group => [group.title, group.rows.map(row => row.name)]);

test("the model menu: favourites first, then providers by name, hidden ones left out, search across providers", () => {
  const current = {provider: 'openai', modelId: 'b1', thinkingLevel: 'off', fastMode: false};
  assert.deepEqual(titles(modelGroups(available, '', current, none, false)), [['Anthropic', ['Alpha One', 'Alpha Two']], ['OpenAI', ['Beta One']]]);
  assert.deepEqual(titles(modelGroups(available, '', undefined, {favorites: ['anthropic:a2'], hidden: ['openai:b1'], shown: []}, false)), [['Favorites', ['Alpha Two']], ['Anthropic', ['Alpha Two', 'Alpha One']]]);
  assert.deepEqual(titles(modelGroups(available, '', current, {favorites: [], hidden: ['openai:b1'], shown: []}, false)), [['Anthropic', ['Alpha One', 'Alpha Two']], ['OpenAI', ['Beta One']]], 'the model in use stays');
  assert.deepEqual(titles(modelGroups(available, '', undefined, {favorites: [], hidden: ['openai:b1'], shown: []}, true)), [['Anthropic', ['Alpha One', 'Alpha Two']], ['OpenAI', ['Beta One']]]);
  assert.deepEqual(titles(modelGroups(available, ' ONE ', undefined, none, false)), [['Anthropic', ['Alpha One']], ['OpenAI', ['Beta One']]]);
  assert.deepEqual([modelGroups(available, 'zzz', undefined, none, false), modelGroups(available, '', current, none, false)[1]?.rows[0]?.isCurrent], [[], true]);
});

test('a model is starred or hidden, never both', () => {
  const starred = toggled(none, 'favorites', 'a:a1');
  assert.deepEqual([starred, toggled(starred, 'hidden', 'a:a1'), toggled(starred, 'favorites', 'a:a1')], [{favorites: ['a:a1'], hidden: [], shown: []}, {favorites: [], hidden: ['a:a1'], shown: []}, none]);
  assert.deepEqual([readPreferences('{"favorites":["a:a1",3],"hidden":"x","shown":["p:q"]}'), readPreferences('{'), readPreferences(null)], [{favorites: ['a:a1'], hidden: [], shown: ['p:q']}, none, none]);
});

test('a model the provider lists that nothing describes waits among the hidden models until shown or starred', () => {
  const models = [row('p', 'known', 'Known'), row('p', 'odd', 'Odd', {provenance: {source: 'provider-list'}})];
  const names = (preferences: ModelPreferences, showsHidden = false) => modelGroups(models, '', undefined, preferences, showsHidden).flatMap(group => group.rows.filter(each => !each.isHidden || showsHidden).map(each => each.name));
  assert.deepEqual([names(none), names(none, true), hasHiddenModels(models, none)], [['Known'], ['Known', 'Odd'], true]);
  const odd = modelGroups(models, '', undefined, none, true)[0]!.rows.find(each => each.modelId === 'odd')!;
  const shown = toggledVisibility(none, odd);
  assert.deepEqual([shown, names(shown), hasHiddenModels(models, shown)], [{favorites: [], hidden: [], shown: ['p:odd']}, ['Known', 'Odd'], false]);
  const visible = modelGroups(models, '', undefined, shown, false)[0]!.rows.find(each => each.modelId === 'odd')!;
  assert.deepEqual(toggledVisibility(shown, visible), none, 'hiding it again only forgets that it was shown');
  assert.deepEqual(names(toggled(none, 'favorites', 'p:odd')), ['Odd', 'Odd', 'Known'], 'a starred one is in the menu, under Favorites too');
});

test('saved names distinguish local provider instances in the composer', () => {
  const models = [row('ollama-first', 'llama', 'Llama', {providerName: 'Desk'}), row('ollama-second', 'llama', 'Llama', {providerName: 'Lab'})];
  assert.deepEqual(modelGroups(models, '', undefined, none, false).map(group => group.title), ['Desk', 'Lab']);
  assert.deepEqual(modelGroups(models, 'lab', undefined, none, false).map(group => group.title), ['Lab']);
});

test("the thinking menu offers the levels the model takes (availableThinkingLevels) and Speed where it has fast mode; a provider with no name shows its id", () => {
  const models = [row('p', 'own', 'Own', {availableThinkingLevels: ['low', 'high']}), row('p', 'fast', 'Fast', {supportsFastMode: true}), row('p', 'one', 'One', {availableThinkingLevels: ['off'], reasoning: false}), row('p', 'bare', 'Bare', {availableThinkingLevels: undefined})];
  const of = (modelId: string) => thinkingOf(models, {provider: 'p', modelId, thinkingLevel: 'off', fastMode: false});
  assert.deepEqual([of('own'), of('fast'), of('one'), of('bare')], [{levels: ['low', 'high'], hasFastMode: false}, {levels: ['off', 'minimal', 'low', 'medium', 'high'], hasFastMode: true}, {levels: [], hasFastMode: false}, {levels: [], hasFastMode: false}]);
  assert.deepEqual(modelGroups(models, '', undefined, none, false).map(group => group.title), ['p']);
});

test('fast mode from the model’s diagnostics: cooling down until a time, off, or free', () => {
  const with_ = (details: unknown) => row('p', 'm', 'M', {supportsFastMode: true, diagnostics: [{type: 'other'}, {type: 'model_fast_mode', details}]});
  assert.deepEqual([fastModeState(with_({status: 'cooldown', retryAt: '2026-11-13T15:40:00Z'})), fastModeState(with_({status: 'cooldown', retryAt: 'soon'})), fastModeState(with_({status: 'off'})), fastModeState(row('p', 'm', 'M')), fastModeState(undefined)], [{status: 'cooldown', retryAt: new Date('2026-11-13T15:40:00Z')}, {status: 'cooldown', retryAt: undefined}, {status: 'off'}, {status: 'free'}, {status: 'free'}]);
});

test('a host sending pictures is offered every model not known to refuse them, and keeps the one in use', () => {
  const models = [row('p', 'eyes', 'Eyes'), row('p', 'blind', 'Blind', {supportsVision: false}), row('p', 'used', 'Used', {supportsVision: false}), row('p', 'unknown', 'Unknown', {supportsVision: undefined})];
  const current = {provider: 'p', modelId: 'used', thinkingLevel: 'off', fastMode: false};
  assert.deepEqual([offeredModels(models, true, current).map(model => model.id), offeredModels(models, false, current).length], [['eyes', 'used', 'unknown'], 4]);
  assert.deepEqual([carriesPictures([{id: 'a', type: 'file', mimeType: 'image/png'}]), carriesPictures([{id: 'b', type: 'selection', selectionKind: 'region'}]), carriesPictures([{id: 'c', type: 'file', mimeType: 'text/plain'}, {id: 'd', type: 'tab'}])], [true, true, false]);
});


const settle = () => new Promise(resolve => setTimeout(resolve));
function places(page: Record<string, string>, kept: Record<string, unknown>) {
  const listeners: ((changes: Record<string, unknown>) => void)[] = [];
  const area = {
    get: async (key: string) => (key in kept ? {[key]: kept[key]} : {}),
    set: async (items: Record<string, unknown>) => (Object.assign(kept, items), listeners.forEach(listener => listener(Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, {newValue}]))))),
    onChanged: {addListener: (listener: (changes: Record<string, unknown>) => void) => void listeners.push(listener)},
  };
  return {area, storage: sharedStorage({getItem: key => page[key] ?? null, setItem: (key, value) => void (page[key] = value), removeItem: key => void delete page[key]}, area)};
}

test("the default for actions lives in the extension's storage: a page's older choice moves there once, and its copy follows", async () => {
  const page: Record<string, string> = {[FINAL_CONFIRM_KEY]: 'false'};
  const kept: Record<string, unknown> = {};
  const {area, storage} = places(page, kept);
  await settle();
  assert.deepEqual([kept, await savedAccessFields(area)], [{[FINAL_CONFIRM_KEY]: 'false'}, {runtimeConfig: {finalConfirm: false}}], 'the choice made before is kept, and the worker reads it');
  storage.setItem(FINAL_CONFIRM_KEY, 'true');
  storage.setItem(REMEMBER_MODE_KEY, 'true');
  assert.deepEqual([kept, page], [{[FINAL_CONFIRM_KEY]: 'true'}, {[FINAL_CONFIRM_KEY]: 'true', [REMEMBER_MODE_KEY]: 'true'}], 'only the default for actions is shared');
  // Another page saved "Don't ask": this page's copy follows, and a page opened later starts from it.
  await area.set({[FINAL_CONFIRM_KEY]: 'false'});
  const later: Record<string, string> = {[FINAL_CONFIRM_KEY]: 'true'};
  places(later, kept);
  await settle();
  assert.deepEqual([storage.getItem(FINAL_CONFIRM_KEY), later[FINAL_CONFIRM_KEY], kept[FINAL_CONFIRM_KEY]], ['false', 'false', 'false']);
  assert.deepEqual(await savedAccessFields(places({}, {}).area), {runtimeConfig: {finalConfirm: true}}, 'never chosen: it asks');
});

/** Every `.ts` and `.tsx` file of the extension that ships: no tests, stand-ins or previews. */
function sources(folder: URL): URL[] {
  return readdirSync(folder, {withFileTypes: true}).flatMap(entry => {
    if (entry.isDirectory()) return entry.name === 'preview' || entry.name === 'testing' ? [] : sources(new URL(`${entry.name}/`, folder));
    return /\.tsx?$/.test(entry.name) && !/\.test\.|stand-in/.test(entry.name) ? [new URL(entry.name, folder)] : [];
  });
}
/** The text of the call that starts at `from`, to its closing bracket. */
function callAt(text: string, from: number): string {
  let depth = 0;
  for (let at = text.indexOf('(', from); at < text.length; at++) {
    if (text[at] === '(') depth++;
    else if (text[at] === ')' && --depth === 0) return text.slice(from, at + 1);
  }
  return text.slice(from);
}

test('every place that starts a chat sends whether it asks before acting', () => {
  const root = new URL('../../', import.meta.url);
  const found: Record<string, string[]> = {};
  for (const file of sources(root)) {
    const text = readFileSync(file, 'utf8');
    // A chat is made by `sessions.createAndPrompt`, or by `sessions.create` for a goal or a swarm started in a new chat (chat-composer.md
    // 6.5); any other procedure that makes one must be added here first.
    for (const match of text.matchAll(/(?:mutate|query)\(\s*'(sessions\.create\w*|sessions\.start\w*|chats\.create\w*)'/g)) {
      const call = callAt(text, match.index);
      const name = file.pathname.slice(root.pathname.length);
      // Sent in the call itself: resolved there, or read just before it from the extension's storage.
      // Mini keeps its fully resolved request across retries, including its original access settings.
      // Mini's launcher builds that request from the new chat's own `newChatRequest`, which carries the composer's
      // resolved fields; that method must keep spreading them.
      const storeText = readFileSync(new URL('chat/session/store.ts', root), 'utf8');
      const composedByStore = /const request = \{[^;]*?\.\.\.composed\b/.test(text) && /chat\.newChatRequest\(/.test(text)
        && /async newChatRequest\([^)]*\) \{[\s\S]{0,400}?\.\.\.newChatFields\(\)/.test(storeText);
      const preparedRequest = /, request\)$/.test(call) && (/const request = \{[^;]*?\.\.\.newChatAccessFields\(/.test(text) || composedByStore);
      const sends = preparedRequest || /\.\.\.newChatAccessFields\(/.test(call) || (/\.\.\.fields\b|, fields\)/.test(call) && /\.\.\.newChatAccessFields\(/.test(text)) ? 'resolved' : /\.\.\.newChatFields\(\)/.test(call) && /const newChatFields = \(\) => \{[\s\S]{0,1500}?\.\.\.newChatAccessFields\(/.test(text) ? 'resolved' : /\.\.\.access\b/.test(call) && /const access = await savedAccessFields\(/.test(text) ? 'saved' : 'MISSING';
      (found[name] ??= []).push(`${match[1]}: ${sends}`);
    }
  }
  assert.deepEqual(found, {
    'app/GitHubInbox.tsx': ['sessions.createAndPrompt: resolved'],
    'app/ProjectHostAgents.tsx': ['sessions.create: resolved'],
    'app/WorktreeCockpit.tsx': ['sessions.createAndPrompt: resolved'],
    'audio-brain/AudioBrainPage.tsx': ['sessions.createAndPrompt: saved'],
    'audio-brain/PanelAudioBrain.tsx': ['sessions.createAndPrompt: saved'],
    'chat/session/store.ts': ['sessions.createAndPrompt: resolved', 'sessions.create: resolved', 'sessions.create: resolved', 'sessions.create: resolved', 'sessions.create: resolved'],
    'minipopup/question.ts': ['sessions.createAndPrompt: resolved'],
    'newtab/view/NewTab.tsx': ['sessions.createAndPrompt: resolved', 'sessions.create: resolved', 'sessions.create: resolved'],
    'settings/pages/Channels.tsx': ['sessions.createAndPrompt: resolved'],
    'settings/chat-context.ts': ['sessions.createAndPrompt: resolved'],
    'tab-search/ask.ts': ['sessions.createAndPrompt: saved'],
    'tab-search/context-ask.ts': ['sessions.createAndPrompt: saved'],
    'worker/developer-actions.ts': ['sessions.create: saved'],
    'worker/remix.ts': ['sessions.createAndPrompt: saved'],
  });
});

test('a deprecated model stays in the menu for a choice by hand, marked, in the daemon’s order (after the rest)', () => {
  const rows = modelGroups([row('google', 'g1', 'Gemini 4 Carbon'), row('google', 'g0', 'Gemini 4 Argon', {deprecated: true})], '', undefined, none, false)[0]!.rows;
  assert.deepEqual(rows.map(each => [each.name, each.isDeprecated]), [['Gemini 4 Carbon', false], ['Gemini 4 Argon', true]]);
});
