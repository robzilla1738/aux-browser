// The mini popup's rules: mini-popup.md acceptance for sizing, hiding and keys.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chatAddress, draftScope, heightFor, launcherScope, hidesOnBlur, isContextLost, isNewSessionKey, mayRecover} from './popup.ts';

test('a new chat is 92 high with one line, grows with the draft to 320, starts at 148 with attachments; an open chat is 534', () => {
  const height = (more: Partial<Parameters<typeof heightFor>[0]>) => heightFor({hasChat: false, hasAttachments: false, inputHeight: 36, oneLineHeight: 36, ...more});
  assert.deepEqual([height({}), height({inputHeight: 76.2}), height({inputHeight: 900}), height({hasAttachments: true}), height({hasAttachments: true, inputHeight: 56}), height({hasChat: true, inputHeight: 900})], [92, 133, 320, 148, 168, 534]);
});

test('losing focus hides a new chat only, and not while a menu window or a picker has the focus', () => {
  const state = {hasChat: false, isInputEnabled: true, hasMenuWindow: false, isPickerOpen: false};
  assert.deepEqual([hidesOnBlur(state), hidesOnBlur({...state, hasChat: true}), hidesOnBlur({...state, isInputEnabled: false}), hidesOnBlur({...state, hasMenuWindow: true}), hidesOnBlur({...state, isPickerOpen: true})], [true, false, false, false, false]);
});

test('⌘N starts a new session in an open chat only; a lost extension context reloads the page once in ten seconds', () => {
  const key = {key: 'n', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false};
  assert.deepEqual([isNewSessionKey(key, true), isNewSessionKey(key, false), isNewSessionKey({...key, metaKey: false, ctrlKey: true, key: 'N'}, true), isNewSessionKey({...key, shiftKey: true}, true), isNewSessionKey({...key, altKey: true}, true), isNewSessionKey({...key, isComposing: true}, true), isNewSessionKey({...key, metaKey: false}, true)], [true, false, true, false, false, false, false]);
  assert.deepEqual([isContextLost(new Error('Extension context invalidated.')), isContextLost(new Error('No.')), mayRecover(null, 50_000), mayRecover('45000', 50_000), mayRecover('30000', 50_000)], [true, false, true, false, true]);
  assert.deepEqual([chatAddress(4, 'c1'), draftScope(4), launcherScope(4)], ['aux-app.html#/u/4/tasks/c1/', 'mini-popup-account:4:new', 'mini-popup-account:4:launcher']);
});
