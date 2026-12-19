import {ArrowRightLeft, ArrowUpRight, Lock, LockOpen} from 'lucide-react';
import {useEffect, useState} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import {spelledKeys} from '../../kit/shortcut.ts';
import {offersCommand, readExperiments} from '../../platform/experiments.ts';
import {call, has, type Api, type Env} from '../env.ts';
import {Group, Page, PressableRow, Row, Section} from '../kit/Kit.tsx';
import {messageOf} from '../toasts.ts';
import {ShortcutProfiles} from './ShortcutProfiles.tsx';
import {chatShortcutWith, CodingShortcuts} from './CodingShortcuts.tsx';
import {canEditShortcuts, KeysField, saveWithToasts, shortcutApi} from './KeysField.tsx';
import {defaultKeysOf, descriptionOf, fallbackBindings, grouped, keysOf, MINI_POPUP_COMMAND, titleOf, type Binding} from './shortcuts.ts';
import {t} from '../../strings/t.ts';

function ShortcutRow({env, binding, isEditable, isBusy, onChord, onReset, onAlways}: {env: Env; binding: Binding; isEditable: boolean; isBusy: boolean; onChord(chord: string): void; onReset(): void; onAlways(isOn: boolean): void}) {
  const title = titleOf(binding);
  const keys = keysOf(binding, env.isMac);
  const defaultKeys = defaultKeysOf(binding, env.isMac);
  const canLock = has(env.prefs, 'setShortcutAlwaysForAux') && binding.alwaysForAux !== undefined && binding.commandId !== MINI_POPUP_COMMAND;
  const Padlock = binding.alwaysForAux ? Lock : LockOpen;
  return (
    <Row title={title} description={descriptionOf(binding)}>
      <span className="settings-shortcut">
        {isEditable ? (
          <KeysField env={env} label={t('{1} shortcut', title)} keys={keys} defaultKeys={defaultKeys} isDisabled={isBusy} onChord={onChord} />
        ) : (
          <button type="button" className="settings-keys__fixed" title={t('Update Aux to customize this shortcut.')}>
            <Keycaps keys={keys} isLarge hasTip={false} placeholder={t('Not set')} />
          </button>
        )}
        {canLock ? (
          <button type="button" className="kit-button kit-button--ghost kit-button--icon" data-on={binding.alwaysForAux} aria-pressed={binding.alwaysForAux} aria-label={t('Always use {1} for Aux', title)} title={binding.alwaysForAux ? t('Always used for Aux, even on pages that use these keys') : t('Always use for Aux, even on pages that use these keys')} disabled={isBusy || !keys.length} onClick={() => onAlways(!binding.alwaysForAux)}>
            <Padlock size={14} strokeWidth={1.75} aria-hidden />
          </button>
        ) : null}
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={t('Reset {1} shortcut', title)} title={t('Reset to {1}', spelledKeys(defaultKeys))} disabled={!isEditable || isBusy || !binding.isCustomized} onClick={onReset}>
          <ArrowRightLeft size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </span>
    </Row>
  );
}

/** The browser's bindings, less the commands of an experiment switched off (Smart copy and Pop out element). */
async function readBindings(prefs: Api): Promise<Binding[]> {
  const [bindings, experiments] = await Promise.all([call<Binding[]>(prefs, 'getKeyboardShortcuts'), readExperiments(prefs)]);
  return bindings.filter(binding => offersCommand(binding.commandId, experiments));
}

/** The Mini popup's own setting, read where `popup` exists: whether it is on, and its keys as written. */
type PopupState = {isEnabled?: boolean; keys?: string; isReading: boolean};

export function Shortcuts({env}: {env: Env}) {
  const {prefs, popup, toaster} = env;
  const isEditable = canEditShortcuts(prefs);
  const hasList = has(prefs, 'getKeyboardShortcuts');
  const popupSetsKeys = has(popup, 'getShortcut', 'setShortcut') && has(prefs, 'setShortcutHandlingSuspended');
  const [bindings, setBindings] = useState<Binding[] | undefined>(() => (hasList ? undefined : fallbackBindings(env.isMac)));
  const [failure, setFailure] = useState('');
  const [isBusy, setBusy] = useState(false);
  const [asked, setAsked] = useState(0);
  const [popupState, setPopupState] = useState<PopupState>({isReading: popup !== undefined});
  useEffect(() => {
    if (!hasList) return;
    setFailure('');
    void readBindings(prefs).then(setBindings, error => setFailure(messageOf(error) || t('Could not load shortcuts.')));
  }, [prefs, asked]);
  const readPopup = async () => {
    if (!popup) return;
    setPopupState(state => ({...state, isReading: true}));
    const isEnabled = has(popup, 'getEnabled') ? await call<boolean>(popup, 'getEnabled').catch(() => undefined) : true;
    const keys = has(popup, 'getShortcut') ? await call<string>(popup, 'getShortcut').catch(() => undefined) : undefined;
    setPopupState({isEnabled, keys, isReading: false});
  };
  useEffect(() => void readPopup(), [popup]);

  /** One write at a time: every row is disabled meanwhile. */
  const busy = async (work: () => Promise<void>) => {
    setBusy(true);
    await work();
    setBusy(false);
  };
  const api = isEditable ? shortcutApi(prefs) : undefined;
  const failed = (error: unknown) => toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description: messageOf(error)});
  const reread = async () => {
    if (hasList) setBindings(await readBindings(prefs));
    await readPopup();
  };
  const savePopupKeys = (chord: string) => busy(() => call(popup!, 'setShortcut', chord).then(reread).catch(failed));
  /** A browser command's new keys, unless a chat shortcut has them: then Replace gives the chat's none first. */
  const saveBrowserKeys = (commandId: number, chord: string, save: () => Promise<unknown>) => {
    const chatKey = chatShortcutWith(env, chord);
    if (!chatKey) return void busy(async () => void (await save()));
    toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description: t('“{1}” already uses this shortcut.', chatKey.title),
      action: {label: t('Replace'), run: () => void busy(async () => void ((await chatKey.release()) ? await save() : undefined))}});
  };
  const clearBrowser = (binding: Binding) => api!.setKeyboardShortcut(binding.commandId, '', true).then(reread).then(() => true, error => (failed(error), false));

  return (
    <Page title={t('Shortcuts')}>
      {failure ? (
        <p className="settings-alert" role="alert">
          {failure}{' '}
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setAsked(asked + 1)}>
            {t('Retry')}
          </button>
        </p>
      ) : null}
      {grouped(bindings ?? []).map(group => (
        <Section key={group.title} title={group.title}>
          <Group>
            {group.bindings.map(listed => {
              const isMiniPopup = listed.commandId === MINI_POPUP_COMMAND;
              // The Mini popup's row shows its own setting, and follows its enabled and loading states.
              const binding = isMiniPopup && popupState.keys !== undefined ? {...listed, serializedShortcut: popupState.keys, isCustomized: popupState.keys !== listed.defaultSerializedShortcut} : listed;
              const viaPopup = isMiniPopup && !isEditable && popupSetsKeys;
              return (
                <ShortcutRow
                  key={binding.commandId}
                  env={env}
                  binding={binding}
                  isEditable={isEditable || viaPopup}
                  isBusy={isBusy || (isMiniPopup && popup !== undefined && (popupState.isReading || !popupState.isEnabled))}
                  onChord={chord => saveBrowserKeys(binding.commandId, chord, () => (viaPopup ? call(popup!, 'setShortcut', chord).then(reread).catch(failed) : saveWithToasts(api!, toaster, binding.commandId, chord, reread)))}
                  onReset={() => void (viaPopup ? savePopupKeys(binding.defaultSerializedShortcut) : busy(() => api!.resetKeyboardShortcut(binding.commandId).then(reread).catch(failed)))}
                  onAlways={isOn => void busy(() => call(prefs!, 'setShortcutAlwaysForAux', binding.commandId, isOn).then(reread).catch(failed))}
                />
              );
            })}
          </Group>
        </Section>
      ))}
      {bindings ? <CodingShortcuts env={env} bindings={bindings} isBusy={isBusy} {...(api ? {clearBrowser} : {})} /> : null}
      <Section title={t('Manage')}>
        {has(prefs, 'getShortcutProfile', 'exportShortcutProfile', 'importShortcutProfile', 'resetShortcutProfile') ? <ShortcutProfiles env={env} prefs={prefs} isDisabled={isBusy} onApplied={() => void reread()} /> : null}
        <Group>
          <PressableRow title={t('Extension shortcuts')} description={t('Manage shortcuts for Aux extensions')} onPress={() => env.open('chrome://extensions/shortcuts')} trailing={<ArrowUpRight size={16} strokeWidth={1.75} aria-hidden />} />
        </Group>
      </Section>
    </Page>
  );
}
