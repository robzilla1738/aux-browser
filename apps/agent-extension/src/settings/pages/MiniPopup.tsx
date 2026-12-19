import {ArrowRightLeft} from 'lucide-react';
import {useEffect, useState} from 'react';
import {call, has, useSetting, type Api, type Env} from '../env.ts';
import {Group, Page, Row, Section, Spinner, Switch, TilePicture} from '../kit/Kit.tsx';
import {messageOf, type Toaster} from '../toasts.ts';
import {COMMANDS, MINI_POPUP_COMMAND, shownKeys} from './shortcuts.ts';
import {canEditShortcuts, KeysField, saveWithToasts, shortcutApi} from './KeysField.tsx';
import {MiniLibrary} from './MiniLibrary.tsx';
import {t} from '../../strings/t.ts';

/** The Mini popup's keys as written, and the default Reset restores. */
type Keys = {written: string; fallback: string};

/** Where the Mini popup's keys are read and written: the browser's shortcut list, else an older browser's popup API;
 * nothing where neither is. `write` says a failure in a toast (with Replace for keys another command has) and calls
 * `onSaved` once the keys are saved. Settings › Mini popup and setup's Customize appearance both use it. */
export function miniPopupKeys(prefs: Api | undefined, popup: Api | undefined, toaster: Toaster): {read(): Promise<Keys | undefined>; write(chord: string, onSaved: () => void): Promise<void>} | undefined {
  if (canEditShortcuts(prefs))
    return {
      read: async () => {
        const binding = (await shortcutApi(prefs).getKeyboardShortcuts()).find(each => each.commandId === MINI_POPUP_COMMAND);
        return binding && {written: binding.serializedShortcut, fallback: binding.defaultSerializedShortcut};
      },
      write: (chord, onSaved) => saveWithToasts(shortcutApi(prefs), toaster, MINI_POPUP_COMMAND, chord, onSaved),
    };
  if (!has(popup, 'getShortcut', 'setShortcut') || !has(prefs, 'setShortcutHandlingSuspended')) return undefined;
  return {
    read: async () => ({written: await call<string>(popup, 'getShortcut'), fallback: COMMANDS[MINI_POPUP_COMMAND]![2]!}),
    write: (chord, onSaved) => call(popup, 'setShortcut', chord).then(onSaved, error => toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description: messageOf(error)})),
  };
}

function ShortcutRow({env, screen = false}: {env: Env; screen?: boolean}) {
  const [api] = useState<ReturnType<typeof miniPopupKeys>>(() => {
    if (!screen) return miniPopupKeys(env.prefs, env.popup, env.toaster);
    const popup = env.popup!;
    return {
      read: async () => ({written: await call<string>(popup, 'getScreenShortcut'), fallback: 'Ctrl+Alt+Space'}),
      write: (chord, onSaved) => call(popup, 'setScreenShortcut', chord).then(onSaved, error => env.toaster.show({kind: 'error', title: t('Couldn’t update shortcut'), description: messageOf(error)})),
    };
  });
  const [keys, setKeys] = useState<Keys>();
  const [isFailed, setFailed] = useState(false);
  const [isSaving, setSaving] = useState(false);
  const read = async () => {
    try {
      setKeys(await api?.read());
    } catch {
      setFailed(true);
    }
  };
  useEffect(() => void read(), []);
  if (!api) return <Row title={t('Keyboard shortcut')} description={t('Update Aux to customize this shortcut.')} />;

  const save = async (chord: string) => {
    if (chord === keys?.written) return;
    setSaving(true);
    await api.write(chord, () => env.toaster.show({kind: 'success', title: t('Mini popup shortcut updated')}));
    await read();
    setSaving(false);
  };
  const isDisabled = !keys || isFailed || isSaving;
  return (
    <Row title={screen ? t('Ask about this…') : t('Keyboard shortcut')}>
      <span className="settings-shortcut">
        <KeysField env={env} label={screen ? t('Ask about this…') : t('Mini popup shortcut')} keys={shownKeys(keys?.written ?? '', env.isMac)} defaultKeys={keys && shownKeys(keys.fallback, env.isMac)} isDisabled={isDisabled} onChord={chord => void save(chord)} />
        <button type="button" className="kit-button kit-button--ghost kit-button--icon" aria-label={screen ? t('Reset to default') : t('Reset Mini popup shortcut')} title={t('Reset to default')} disabled={isDisabled} onClick={() => void save(keys!.fallback)}>
          <ArrowRightLeft size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </span>
    </Row>
  );
}

export function useMiniPopupEnabled({popup, toaster}: Env) {
  return useSetting<boolean>(
    popup && {read: async () => (has(popup, 'getEnabled') ? call<boolean>(popup, 'getEnabled') : true), write: next => call(popup, 'setEnabled', next), toaster, failure: t('Couldn’t update mini popup')},
  );
}

export function MiniPopup({env}: {env: Env}) {
  const {popup} = env;
  const canSet = has(popup, 'setEnabled');
  const [enabled, setEnabled] = useMiniPopupEnabled(env);
  return (
    <Page title={t('Mini popup')}>
      <Group>
        <div className="settings-tile">
          <div className="settings-tile__text">
            <p className="settings-tile__title">{t('Search or ask Aux')}</p>
            <p className="settings-tile__description">{t('Find tabs, open apps and files, or ask Aux from anywhere on your Mac.')}</p>
          </div>
          <TilePicture url={env.host.miniPopupPictureUrl} label={t('Mini popup')} />
        </div>
      </Group>
      {popup ? (
        <Section title={t('Mini popup')} hidesHeading>
          <Group>
            <Row title={t('Enable Mini popup')} description={canSet ? t('Open Mini popup from anywhere with your shortcut') : t('Unavailable in this browser version')}>
              {enabled.isLoaded ? <Switch label={t('Enable Mini popup')} isOn={enabled.value ?? true} isDisabled={!canSet || enabled.isSaving} onChange={setEnabled} /> : <Spinner />}
            </Row>
            {enabled.value ? <ShortcutRow env={env} /> : null}
            {enabled.value && has(popup, 'getScreenShortcut', 'setScreenShortcut') ? <ShortcutRow env={env} screen /> : null}
          </Group>
        </Section>
      ) : null}
      {popup && enabled.value !== false ? <MiniLibrary env={env} /> : null}
    </Page>
  );
}
