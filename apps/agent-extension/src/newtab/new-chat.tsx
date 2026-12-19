// New Tab's New chat section (view/Sections.tsx): the app's own new chat (app/ChatPage.tsx, NewChat), drawn live in this
// page over the browser and daemon New Tab already has, so Home and the new chat move together under the fingers. It is
// fetched when New chat is about to be wanted (its hint hovered, focused or pressed, or a swipe toward it begun), never
// for the first frame. Its message makes the chat, and the tab goes to the chat's page with the chat handed over
// (handoff.ts), as Home's Aux mode does.
import '../settings/settings-shared.css';
import '../app/app.css';
import {useEffect, useRef, useState, type ComponentType} from 'react';
import {NewChat} from '../app/ChatPage.tsx';
import {ChatSkeleton} from '../app/ChatSkeleton.tsx';
import type {AppEnv} from '../app/env.ts';
import {pageEnv} from '../app/page-env.ts';
import {createDraftStore, type DraftStore} from '../chat/composer/draft-store.ts';
import {browserDictation, type DictationApi} from '../chat/composer/dictation-api.ts';
import {loadRichEditor, RichEditorContext} from '../chat/composer/rich/context.ts';
import {DictationContext} from '../chat/composer/view/Dictation.tsx';
import {handOpenedChat, openHandedChat} from '../chat/session/handoff.ts';
import {whenReachable} from '../chat/session/reach.ts';
import type {Chat, MadeChat} from '../chat/session/store.ts';
import {VisualHostContext, type VisualHost} from '../chat/visual/context.ts';
import {browserVisualHost} from '../chat/visual/host.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import type {Daemon, RawReader} from '../platform/daemon.ts';
import {auxAddress} from '../platform/pages.ts';
import {ErrorBoundary, Failed, Group} from '../settings/kit/Kit.tsx';
import type {Toaster} from '../settings/toasts.ts';
import {t} from '../strings/t.ts';

/** What the new chat runs over: the app's page env for the profile's account, and the page's dictation and visuals. */
export type NewChatPlace = {env: AppEnv; dictation?: DictationApi | undefined; visualHost?: VisualHost; openHandedChat?(path: string): void};

export type NewChatProps = {
  /** All in view: its message field takes the keyboard. */
  isShown: boolean;
  /** The chat's store, once it is made: New Tab puts Home's words into it as it arrives. */
  onChat(chat: Chat): void;
};

const drafts = (local: Storage | undefined): DraftStore => createDraftStore({session: sessionStorage, local}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});

/** The place over this browser: the account the profile is bound to (asked until the daemon answers, as aux-app.html
 * does), and every other app address reached as aux-app.html, which takes the tab's place. The drafts are aux-app.html's
 * own, kept in the same storage, so a new chat's words and choices are the same here and there. */
export async function browserPlace(chrome: AuxChrome, loadDaemon: () => Promise<Daemon & RawReader>, toaster: Toaster): Promise<NewChatPlace> {
  const daemon = await loadDaemon();
  const {accountId} = await whenReachable(() => daemon.binding(), (run, ms) => setTimeout(run, ms));
  const kept = drafts(localStorage), tasks = drafts(undefined);
  addEventListener('pagehide', () => (kept.flushAll(), tasks.flushAll()));
  addEventListener('beforeunload', event => (kept.hasUnsavedDraft() || tasks.hasUnsavedDraft()) && event.preventDefault());
  const env = pageEnv({chrome, daemon, toaster, accountId: String(accountId), drafts: kept, taskDrafts: tasks,
    href: auxAddress,
    navigate: (path, how) => (how === 'replace' ? location.replace(auxAddress(path)) : location.assign(auxAddress(path)))});
  return {env, dictation: browserDictation((chrome as unknown as {auxBrowserPreferences?: Record<string, unknown>}).auxBrowserPreferences),
    visualHost: browserVisualHost(chrome, daemon), openHandedChat: path => openHandedChat(auxAddress(path), 'new')};
}

/** What the section shows when the new chat cannot draw: a reload is the way back. */
const failed = (retry: () => void) => <Group><Failed title={t('Something went wrong')} description={t('Reload this page to try again.')} action={t('Reload')} onRetry={retry} /></Group>;

/** The section's content over `place`: the skeleton until the account is known, then the new chat. */
export function newChatSection(place: Promise<NewChatPlace>): ComponentType<NewChatProps> {
  return function NewChatSection({isShown, onChat}) {
    const [ready, setReady] = useState<NewChatPlace | {failure: unknown}>();
    useEffect(() => void place.then(setReady, failure => setReady({failure})), []);
    const chat = useRef<Chat>(undefined);
    if (!ready) return <ChatSkeleton isNew />;
    if ('failure' in ready) return failed(() => location.reload());
    const {env, dictation, visualHost = {}} = ready;
    /** The chat made: its page shows it, drawn complete in its first frame from what this page hands over. */
    const created = (chatId: string, made?: MadeChat) => {
      const models = chat.current?.models.get();
      const path = `/u/${env.accountId}/tasks/${encodeURIComponent(chatId)}/`;
      if (made && ready.openHandedChat && handOpenedChat(sessionStorage, {accountId: env.accountId, session: {...made.session, ...(made.messages.length ? {status: 'running'} : {})}, messages: [...made.messages], ...(models ? {models} : {}), at: Date.now()}))
        ready.openHandedChat(path);
      else env.navigate(path, 'replace');
    };
    return (
      <ErrorBoundary fallback={failed}>
        <RichEditorContext value={loadRichEditor}>
          <DictationContext value={dictation}>
            <VisualHostContext value={visualHost}>
              <NewChat env={env} projectId={null} isShown={isShown} onCreated={created} onChat={made => ((chat.current = made), onChat(made))} />
            </VisualHostContext>
          </DictationContext>
        </RichEditorContext>
      </ErrorBoundary>
    );
  };
}
