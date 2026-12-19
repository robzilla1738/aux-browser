// Load the chat editor, its menus and project choices when the user opens a draft or conversation.
import '../chat/composer/view/composer.css';
import {Check, User} from 'lucide-react';
import {useEffect, useMemo, useState, useSyncExternalStore, type ReactNode} from 'react';
import {Composer} from '../chat/composer/view/Composer.tsx';
import {Menu, MenuSurfaceContext, ROUND_ICON, type MenuSurface} from '../chat/composer/view/Menus.tsx';
import {t} from '../strings/t.ts';
import {MenuWindow} from './MenuWindow.tsx';
import type {Chat} from '../chat/session/store.ts';
import type {PopupHost, PopupProps, Profile} from './Popup.tsx';

/** The sign-ins menu: only on a new chat, and only when the browser has two profiles or more. The list is read once. */
function SignIns({host}: {host: PopupHost}) {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  useEffect(() => void host.profiles?.list().then(setProfiles, () => {}), []);
  if (profiles.length < 2) return null;
  return (
    <Menu label={t('Sign-ins')} title={t('Switch sign-ins')} icon={User} iconSize={16} isIconOnly width={224} maxHeight={420} triggerClassName={ROUND_ICON}>
      <div className="kit-menu__label">{t('Sign-ins')}</div>
      <div role="radiogroup" aria-label={t('Sign-ins')}>
        {profiles.map(profile => (
          <button key={profile.profileIndex} type="button" role="radio" aria-checked={profile.isCurrent} className="kit-menu__item" disabled={profile.isLocked} onClick={() => (profile.isCurrent ? undefined : void host.profiles!.switchTo(profile.profileIndex).catch(failure => host.toast?.((failure instanceof Error && failure.message) || t('Failed to switch sign-ins'))))}>
            <span className="mini-popup__sign-in" title={profile.name}>
              {profile.name}
            </span>
            {profile.isCurrent ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
          </button>
        ))}
      </div>
    </Menu>
  );
}

type Props = Omit<PopupProps, 'chat'> & {
  chat: Chat;
  hasChat: boolean;
  searchButton: ReactNode;
  trackFilePicker(isOpen: boolean): void;
  pickFolder?: PopupHost['pickFolder'];
};

export default function PopupComposer({chat, host, placeholder, mentionable, mentions, hasChat, searchButton, trackFilePicker, pickFolder}: Props) {
  const isIncognito = useSyncExternalStore(chat.choices.subscribe, () => chat.choices.get().incognito === true);
  const [projects, setProjects] = useState<{id: string; name: string}[]>();
  useEffect(() => void host.listProjects?.().then(setProjects, () => {}), [host]);
  const windows = host.menuWindows;
  const surface = useMemo<MenuSurface | undefined>(() => (windows ? menu => <MenuWindow windows={windows} {...menu} /> : undefined), [windows]);
  return (
    <MenuSurfaceContext value={surface}>
      <Composer
        chat={chat}
        placeholder={hasChat ? t('Reply, @ for context') : placeholder}
        attach={{words: {upload: t('Upload photos & file'), incognitoHint: t('If enabled, browsing history and memory will not be used.')}, incognito: {isOn: isIncognito, canChange: !hasChat, onChange: chat.setIncognito}, ...(pickFolder ? {pickFolder} : {})}}
        onFilePickerChange={trackFilePicker}
        {...(projects?.length ? {projects} : {})}
        {...(mentionable ? {mentionable} : {})} {...(mentions ? {mentions} : {})} {...(host.models ? {onModelSettings: host.models.open} : {})} isMiniPopup autoFocus footerExtras={hasChat ? null : <>{searchButton}<SignIns host={host} /></>} onCommand={command => (command === 'new' ? host.newSession() : undefined)} />
    </MenuSurfaceContext>
  );
}
