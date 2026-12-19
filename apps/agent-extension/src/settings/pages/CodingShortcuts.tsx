// Settings › Shortcuts › Chat and Coding: the chat's shortcuts (chat/keys/keymap.ts), kept in the account's settings
// (`codingShortcuts`), so every Space and window has the same. Rows look and record as the browser's do; keys another
// chat shortcut or a browser command has can be taken with Replace, and the chat's fixed keys can't be taken.
import {ArrowRightLeft} from 'lucide-react';
import {useEffect, useState} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {spelledKeys} from '../../kit/shortcut.ts';
import {t} from '../../strings/t.ts';
import type {ChatActionId} from '../../chat/chat-actions.ts';
import {BARE_CHORDS, CODING_KEYS, keymapOf, KEYMAP_SETTING, keyOf, overridesOf, sameChord, SECTION_TITLES, withChord, type Overrides} from '../../chat/keys/keymap.ts';
import {has, useSlice, type Env} from '../env.ts';
import {Group, Row, Section} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {KeysField} from './KeysField.tsx';
import {shownKeys, titleOf, type Binding} from './shortcuts.ts';

/** Keys the chat keeps for itself (the ⌘/ sheet lists them): no shortcut may take them. */
const FIXED_CHORDS = ['Enter', 'Shift+Enter', 'Command+Enter', 'Escape', 'Command+Slash', 'Command+S', 'Command+F', 'Command+Shift+V', 'Command+Shift+H', 'Command+Shift+Z', 'Alt+Up', 'Alt+Down'];

/** What else has these keys: another chat shortcut, a browser command, or the chat itself. */
export type Taken = {kind: 'chat'; action: ChatActionId; title: string} | {kind: 'browser'; binding: Binding; title: string} | {kind: 'fixed'};

export function takenBy(chord: string, overrides: Overrides, bindings: readonly Binding[], except?: ChatActionId): Taken | undefined {
  if (FIXED_CHORDS.some(fixed => sameChord(fixed, chord))) return {kind: 'fixed'};
  const other = [...keymapOf(overrides)].find(([action, keys]) => action !== except && sameChord(keys, chord));
  if (other) return {kind: 'chat', action: other[0], title: keyOf(other[0])!.title};
  const binding = bindings.find(each => sameChord(each.serializedShortcut, chord));
  return binding && {kind: 'browser', binding, title: titleOf(binding)};
}

/** The chat's shortcuts, after the browser's. `bindings`: the browser's now, to find what keys are taken; `clearBrowser`
 * takes a browser command's keys for Replace, where the browser lets the page change them. */
export function CodingShortcuts({env, bindings, isBusy, clearBrowser}: {env: Env; bindings: readonly Binding[]; isBusy: boolean; clearBrowser?(binding: Binding): Promise<boolean>}) {
  const settings = useSlice(env.settings.settings);
  // The page reads the browser's shortcuts on its own; the account's settings are read here, once, and again on Retry.
  const [failure, setFailure] = useState('');
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (env.settings.settings.get()) return;
    setFailure('');
    void env.settings.load().catch(error => setFailure(messageOf(error) || t('Could not load shortcuts.')));
  }, [env.settings, asked]);
  const isSaving = useSlice(env.settings.pending).has(KEYMAP_SETTING);
  const overrides = overridesOf(settings?.[KEYMAP_SETTING]);
  const keymap = keymapOf(overrides);
  const isEditable = settings !== undefined && has(env.prefs, 'setShortcutHandlingSuspended');
  const save = (next: Overrides) => void env.settings.set(KEYMAP_SETTING, next);
  const refuse = (description: string, replace?: () => void) =>
    env.toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description, ...(replace ? {action: {label: t('Replace'), run: replace}} : {})});

  function choose(action: ChatActionId, chord: string) {
    const taken = takenBy(chord, overrides, bindings, action);
    if (!taken) return save(withChord(overrides, action, chord));
    if (taken.kind === 'fixed') return refuse(t('The chat already uses these keys. Choose other keys.'));
    const message = t('“{1}” already uses this shortcut.', taken.title);
    if (taken.kind === 'chat') return refuse(message, () => save(withChord(overrides, action, chord, taken.action)));
    refuse(message, clearBrowser ? () => void clearBrowser(taken.binding).then(isCleared => (isCleared ? save(withChord(overrides, action, chord)) : undefined)) : undefined);
  }

  return (['chat', 'coding'] as const).map(section => (
    <Section key={section} title={SECTION_TITLES[section]}>
      {failure && section === 'chat' ? (
        <p className="settings-alert" role="alert">
          {failure}{' '}
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setAsked(asked + 1)}>
            {t('Retry')}
          </button>
        </p>
      ) : null}
      <Group>
        {CODING_KEYS.filter(key => key.section === section).map(key => {
          const chord = keymap.get(key.action) ?? '';
          const keys = settings === undefined ? [] : shownKeys(chord, env.isMac);
          const defaultKeys = shownKeys(key.chord, env.isMac);
          return (
            <Row key={key.action} title={key.title} description={key.description}>
              <span className="settings-shortcut">
                {isEditable ? (
                  <KeysField env={env} label={t('{1} shortcut', key.title)} keys={keys} defaultKeys={defaultKeys} bare={BARE_CHORDS} isDisabled={isBusy || isSaving} onChord={next => choose(key.action, next)} />
                ) : (
                  <span className="settings-keys__fixed">
                    <Keycaps keys={keys} isLarge hasTip={false} placeholder={failure ? '' : settings === undefined ? t('Loading…') : t('Not set')} />
                  </span>
                )}
                <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Reset {1} shortcut', key.title)} title={t('Reset to {1}', spelledKeys(defaultKeys))}
                  disabled={!isEditable || isBusy || isSaving || overrides[key.action] === undefined} onClick={() => choose(key.action, key.chord)}>
                  <ArrowRightLeft size={16} strokeWidth={1.75} aria-hidden />
                </button>
              </span>
            </Row>
          );
        })}
      </Group>
    </Section>
  ));
}

/** The chat shortcut that has these keys, for a browser command about to take them: Replace gives it none. */
export function chatShortcutWith(env: Env, chord: string): {title: string; release(): Promise<boolean>} | undefined {
  const overrides = overridesOf(env.settings.settings.get()?.[KEYMAP_SETTING]);
  const found = [...keymapOf(overrides)].find(([, keys]) => sameChord(keys, chord));
  return found && {title: keyOf(found[0])!.title, release: () => env.settings.set(KEYMAP_SETTING, withChord(overrides, found[0], ''))};
}
