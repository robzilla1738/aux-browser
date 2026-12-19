// aux-app.html: the Chats page, the Projects page and a Project's page over the real browser and daemon.
import {browserVisualHost} from '../chat/visual/host.ts';
import {VisualHostContext} from '../chat/visual/context.ts';
import '../tokens/tokens.css';
import '../kit/kit.css';
import '../chat/composer/view/composer.css';
import '../settings/settings-shared.css';
import './app.css';
import './compact-chat.css';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {DictationContext} from '../chat/composer/view/Dictation.tsx';
import {browserDictation} from '../chat/composer/dictation-api.ts';
import {loadRichEditor, RichEditorContext} from '../chat/composer/rich/context.ts';
import {GITHUB_TASK_FRESH_MS, GITHUB_TASK_STORAGE, githubTaskUrl, type GitHubDraftHandoff} from '../chat/code/github-task.ts';
import {createDraftStore} from '../chat/composer/draft-store.ts';
import type {AuxChrome} from '../platform/chrome.ts';
import {documentChatSpace} from '../platform/document-space.ts';
import {createDaemon} from '../platform/daemon.ts';
import {startAttention} from '../chat/session/attention.ts';
import {failureText, whenReachable} from '../chat/session/reach.ts';
import {ErrorBoundary, Failed, Group, Toasts} from '../settings/kit/Kit.tsx';
import {createToaster} from '../settings/toasts.ts';
import {App} from './App.tsx';
import {AppSkeleton} from './AppSkeleton.tsx';
import {takeOpenedChat, type ChatHandoff} from '../chat/session/handoff.ts';
import {isAppAddress, redirectOf, routeOf} from './chat-row.ts';
import {followAccount, type AccountChrome} from '../platform/follow-account.ts';
import type {AppEnv} from './env.ts';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';
import {githubTaskKey, pageEnv} from './page-env.ts';
import {followTaskPage} from './task-page.ts';
import {markWindowPage} from '../platform/window-page.ts';
import {applyDocumentDirection} from '../strings/dir.ts';

declare const chrome: AuxChrome;

applyDocumentDirection();

const daemon = createDaemon(chrome);
// Which chat this page shows, for the daemon's attention map: its address's.
const attention = startAttention(daemon, () => {
  const route = routeOf(location.hash);
  return route?.page === 'chat' ? route.chatId : undefined;
});
addEventListener('hashchange', attention.update);
const toaster = createToaster();
const dictation = browserDictation((chrome as unknown as {auxBrowserPreferences?: Record<string, unknown>}).auxBrowserPreferences);
const root = createRoot(document.getElementById('root')!);
// Visual blocks read the chat's pictures from the daemon and open their links beside this tab.
const visualHost = browserVisualHost(chrome, daemon);

const drafts = createDraftStore({session: sessionStorage, local: localStorage}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});
const taskDrafts = createDraftStore({session: sessionStorage, local: undefined}, {later: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as number)});
addEventListener('pagehide', () => (drafts.flushAll(), taskDrafts.flushAll()));
addEventListener('beforeunload', event => (drafts.hasUnsavedDraft() || taskDrafts.hasUnsavedDraft()) && event.preventDefault());
followTaskPage();
markWindowPage();

async function readGitHubDraft(id: string, accountId: number, spaceId?: string) {
  if (chrome.extension.inIncognitoContext) return undefined;
  const taken = sessionStorage.getItem(githubTaskKey(id));
  const entry = taken ? JSON.parse(taken) as GitHubDraftHandoff :
    ((await chrome.storage.session.get(GITHUB_TASK_STORAGE))[GITHUB_TASK_STORAGE] as Record<string, GitHubDraftHandoff> | undefined)?.[id];
  if (!entry || entry.id !== id || entry.accountId !== accountId || entry.spaceId !== spaceId || !githubTaskUrl(entry.url) || (!taken && Date.now() - entry.at > GITHUB_TASK_FRESH_MS)) return undefined;
  if (!taken) sessionStorage.setItem(githubTaskKey(id), JSON.stringify(entry));
  return entry;
}

/** The page with no page of its own to show: a placeholder before its account is known, or what went wrong with its button. */
const standIn = (content: React.ReactNode, isBusy = false) => (
  <div className="app-shell">
    <main className="app" aria-busy={isBusy}>
      <div className="app-column">{content}</div>
    </main>
  </div>
);
/** A part of a page that throws while it draws leaves this, not a blank page. */
const broken = (reload: () => void) => standIn(<Group><Failed title={t('Something went wrong')} description={t('Reload this page to try again.')} action={t('Reload')} onRetry={reload} /></Group>);

const followed = (accountId: number) => followAccount(chrome as unknown as AccountChrome, String(accountId), daemon, message => toaster.show({kind: 'error', title: message}));

export async function start(hasLoadedChatPage = false) {
  const route = routeOf(location.hash);
  if (route?.page === 'chat' && Number.isFinite(Number(route.accountId))) {
    // The first painted transcript must belong to this tab, even after a tab move.
    const handed = await documentChatSpace(chrome).then(
      () => takeOpenedChat(sessionStorage, route.chatId, route.accountId, Date.now()),
      () => undefined,
    );
    if (handed) {
      if (!hasLoadedChatPage) await import('./handed-chat.ts').then(page => page.registerChatPage(), () => {
        // The ordinary route will render its loading and retry states if the prepared entry fails.
      });
      void whenReachable(() => daemon.binding(), (run, ms) => setTimeout(run, ms)).then(({accountId}) => followed(accountId)).catch(() => {});
      return show(Number(route.accountId), undefined, handed);
    }
  }
  // Drawn at once: the daemon may not be up yet (a first run, a day away, a restored tab), and is asked until it answers.
  const page = route?.page ?? 'chats';
  flushSync(() => root.render(
    <div className="app-shell">
      <main className="app" data-chat={page === 'chat' || page === 'new' || page === 'compare' || undefined} data-page={page} aria-busy>
        <AppSkeleton page={page} />
      </main>
    </div>,
  ));
  let accountId: number;
  let chatSpace;
  try {
    ({accountId, chatSpace} = await whenReachable(() => daemon.binding(), (run, ms) => setTimeout(run, ms)));
    await followed(accountId);
  } catch (failure) {
    // An answer that is not an account (it changed, it was revoked, the profile is unknown): said, with Retry.
    return root.render(standIn(<Group><Failed title={t('Something went wrong')} description={failureText(failure)} onRetry={() => void start()} /></Group>));
  }
  const taskId = route?.page === 'new' ? route.githubTaskId : undefined;
  const githubDraft = taskId ? await readGitHubDraft(taskId, accountId, chatSpace?.spaceId).catch(() => undefined) : undefined;
  const matches = githubDraft ? await daemon.query('sessions.githubTaskProjects', {accountId, url: githubDraft.url}).catch(() => []) as string[] : [];
  show(accountId, githubDraft && {...githubDraft, ...(matches.length === 1 ? {projectId: matches[0]} : {})});
}

/** The page for this account; `handed`, the chat New Tab made, which its store starts from. */
function show(accountId: number, githubTask: AppEnv['githubTask'], handed?: ChatHandoff) {
  const env = pageEnv({chrome, daemon, toaster, drafts, taskDrafts, handed,
    accountId: routeOf(location.hash)?.accountId ?? String(accountId),
    currentAccount: () => routeOf(location.hash)?.accountId ?? String(accountId),
    href: path => `#${path}`,
    navigate: (path, how) => (how === 'replace' ? location.replace(`#${path}`) : void (location.hash = path)),
    ...(githubTask ? {githubTask} : {})});
  const draw = () => {
    // The root, a browser profile and a channel's chats go elsewhere first.
    const target = redirectOf(location.hash, env.accountId);
    if (target) return location.replace(isAppAddress(target) ? `#${target}` : auxAddress(target));
    root.render(
    <ErrorBoundary fallback={broken}>
    <RichEditorContext value={loadRichEditor}>
      <DictationContext value={dictation}>
      <VisualHostContext value={visualHost}>
      <>
        <App env={env} hash={location.hash} />
        <Toasts toaster={toaster} />
      </>
      </VisualHostContext>
      </DictationContext>
    </RichEditorContext>
    </ErrorBoundary>,
    );
  };
  window.addEventListener('hashchange', draw);
  if (handed) flushSync(draw);
  else draw();
}
if (document.documentElement.hasAttribute('data-chat-opening')) {
  addEventListener('aux-chat-opening-failed', () => void start(), {once: true});
} else void start();
