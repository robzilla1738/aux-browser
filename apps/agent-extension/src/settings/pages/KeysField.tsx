import {useEffect, useRef, useState} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {spelledKeys, spokenKeys, type Key} from '../../kit/shortcut.ts';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {call, has, type Api, type Env} from '../env.ts';
import type {Toaster} from '../toasts.ts';
import {createRecorder, saveShortcut, type Binding, type RecorderState, type ShortcutApi} from './shortcuts.ts';
import {t} from '../../strings/t.ts';

export const shortcutApi = (prefs: Api): ShortcutApi => ({
  getKeyboardShortcuts: () => call(prefs, 'getKeyboardShortcuts'),
  setKeyboardShortcut: (commandId, chord, replace) => call(prefs, 'setKeyboardShortcut', commandId, chord, replace),
  resetKeyboardShortcut: commandId => call(prefs, 'resetKeyboardShortcut', commandId),
});

export const canEditShortcuts = (prefs: Api | undefined): prefs is Api => has(prefs, 'getKeyboardShortcuts', 'setKeyboardShortcut', 'resetKeyboardShortcut', 'setShortcutHandlingSuspended');

/** Saves a chord and says what went wrong; a chord another command has can be taken with Replace. Gives the new list. */
export async function saveWithToasts(api: ShortcutApi, toaster: Toaster, commandId: number, chord: string, onSaved: (bindings: Binding[]) => void, replace = false): Promise<void> {
  const result = await saveShortcut(api, commandId, chord, replace);
  if (result.ok) return onSaved(result.bindings);
  toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description: result.description, ...(result.canReplace ? {action: {label: t('Replace'), run: () => void saveWithToasts(api, toaster, commandId, chord, onSaved, true)}} : {})});
}

/**
 * The keys of one command, which record a new chord while they have focus (section 4): one keycap per key, under an
 * invisible input that records and says the keys by name. Its tooltip spells them out, and the default where they
 * differ. Shared with the Mini popup page and setup's Customize appearance.
 */
export function KeysField({env, label, keys, defaultKeys, bare, isDisabled, onChord}: {env: Pick<Env, 'prefs' | 'toaster' | 'isMac'>; label: string; keys: readonly Key[]; defaultKeys?: readonly Key[]; /** Chords taken with no Command, Ctrl or Alt (a chat's ⇧Tab). */ bare?: readonly string[]; isDisabled: boolean; onChord(chord: string): void}) {
  const prefs = env.prefs!;
  const [state, setState] = useState<RecorderState>('idle');
  const input = useRef<HTMLInputElement>(null);
  const [recorder] = useState(() =>
    createRecorder({
      suspend: isSuspended => call(prefs, 'setShortcutHandlingSuspended', isSuspended),
      toast: (title, description) => env.toaster.show({kind: 'error', title, ...(description ? {description} : {})}),
      onState: setState,
      isMac: env.isMac,
      ...(bare ? {bare} : {}),
    }),
  );
  // Recording also ends when the window loses focus or the tab is hidden, and when the row goes away.
  useEffect(() => {
    const end = () => void recorder.end();
    const hidden = () => (document.hidden ? end() : undefined);
    window.addEventListener('blur', end);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('blur', end);
      document.removeEventListener('visibilitychange', hidden);
      end();
    };
  }, [recorder]);
  const status = state === 'preparing' ? t('Preparing…') : state === 'recording' ? t('Press keys…') : keys.length ? '' : t('Not set');
  const spelled = spelledKeys(keys);
  const spelledDefault = spelledKeys(defaultKeys ?? []);
  const tooltip = useTooltip(
    status ? undefined : (
      <>
        {spelled}
        {spelledDefault && spelledDefault !== spelled ? (
          <>
            <br />
            {t('Default: {1}', spelledDefault)}
          </>
        ) : null}
      </>
    ),
  );
  return (
    <>
      <span className="settings-keys" data-recording={state !== 'idle'} {...tooltip.trigger}>
        <span className="settings-keys__caps" aria-hidden>
          <Keycaps keys={status ? [] : keys} isLarge hasTip={false} placeholder={status} />
        </span>
        <input
          ref={input}
          className="settings-keys__input"
          readOnly
          aria-label={label}
          value={status || spokenKeys(keys)}
          disabled={isDisabled}
          onFocus={() => void recorder.start()}
          onBlur={() => void recorder.end()}
          onKeyDown={event => {
            const {keep, chord} = recorder.key({key: event.key, code: event.code, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey, repeat: event.repeat});
            if (!keep) return;
            event.preventDefault();
            event.stopPropagation();
            if (!chord) return;
            onChord(chord);
            input.current?.blur();
          }}
        />
      </span>
      {tooltip.tip}
    </>
  );
}
