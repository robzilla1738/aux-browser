// Settings as one page: the shell around whichever page the address names.
import {lazy, Suspense, useEffect, useLayoutEffect, useMemo, type ComponentType} from 'react';
import {useLoaded, useSlice, type Env} from './env.ts';
import {EmptyState} from './kit/Kit.tsx';
import {WidgetLoading} from './pages/widgets/WidgetLoading.tsx';
import {PAGE_TITLES} from './pages/page-titles.ts';
import {settingsTitle} from './tab-title.ts';
import {General} from './pages/General.tsx';
import {hiddenPages, hiddenSections, type Capabilities} from './routes.ts';
import {indexOf, type Entry} from './search.ts';
import {PageFailed, PagePlaceholder, Shell} from './shell/Shell.tsx';
import {t} from '../strings/t.ts';
import {auxAddress} from '../platform/pages.ts';
import {ContinueHost} from '../continue/ContinueHost.tsx';

type View = ComponentType<{env: Env; capabilities?: Capabilities}>;
function lazyPage(load: () => Promise<View>, usesDaemonSettings = false) {
  let pending: Promise<{default: View}> | undefined;
  const preload = () => pending ??= load().then(view => ({default: view}));
  return {view: lazy(preload), preload, usesDaemonSettings};
}

/** General can paint immediately. The selected region and any settings it needs load independently. */
const VIEWS: Record<string, {view: View; preload?: () => Promise<unknown>; usesDaemonSettings?: boolean}> = {
  general: {view: General},
  appearance: lazyPage(() => import('./pages/Appearance.tsx').then(module => module.Appearance)),
  notifications: lazyPage(() => import('./pages/Notifications.tsx').then(module => module.Notifications), true),
  shortcuts: lazyPage(() => import('./pages/Shortcuts.tsx').then(module => module.Shortcuts)),
  projects: lazyPage(() => import('./pages/Projects.tsx').then(module => module.Projects)),
  'memories/settings': lazyPage(() => import('./pages/MemoryConfigure.tsx').then(module => module.MemoryConfigure), true),
  'mini-popup': lazyPage(() => import('./pages/MiniPopup.tsx').then(module => module.MiniPopup)),
  'archived-chats': lazyPage(() => import('./pages/ArchivedChats.tsx').then(module => module.ArchivedChats)),
  communication: lazyPage(() => import('./pages/Communications.tsx').then(module => module.Communications), true),
  'experiments/context-awareness': lazyPage(() => import('./pages/ContextAwareness.tsx').then(module => module.ContextAwareness), true),
  'experiments/playbooks': lazyPage(() => import('./pages/PlaybooksPage.tsx').then(module => module.PlaybooksPage)),
  'experiments/webkit': lazyPage(() => import('./pages/WebKit.tsx').then(module => module.WebKit)),
  'experiments/widgets': lazyPage(() => import('./pages/Widgets.tsx').then(module => module.Widgets)),
  'experiments/detect-tools': lazyPage(() => import('./pages/Experimental.tsx').then(module => module.DetectTools)),
  'experiments/live-tab': lazyPage(() => import('./pages/Experimental.tsx').then(module => module.LiveTab)),
  'memories/import': lazyPage(() => import('./pages/Experimental.tsx').then(module => module.MemoryImport)),
  account: lazyPage(() => import('./pages/Account.tsx').then(module => module.Account), true),
  channels: lazyPage(() => import('./pages/Channels.tsx').then(module => module.Channels)),
  model: lazyPage(() => import('./pages/Models.tsx').then(module => module.Models), true),
  voice: lazyPage(() => import('./pages/Voice.tsx').then(module => module.Voice)),
  agents: lazyPage(() => import('./pages/Agent.tsx').then(module => module.Agent), true),
  permissions: lazyPage(() => import('./pages/Permissions.tsx').then(module => module.Permissions), true),
  'computer-use': lazyPage(() => import('./pages/ComputerUse.tsx').then(module => module.ComputerUse), true),
  'memories/files': lazyPage(() => import('./pages/MemoryPages.tsx').then(module => module.MemoryFiles)),
  'memories/histories': lazyPage(() => import('./pages/MemoryPages.tsx').then(module => module.MemoryHistory)),
  inbox: lazyPage(() => import('./pages/Inbox.tsx').then(module => module.Inbox)),
  'plugins/skills': lazyPage(() => import('./pages/Skills.tsx').then(module => module.Skills)),
  'plugins/agents': lazyPage(() => import('./pages/AgentFiles.tsx').then(module => module.AgentFilesPage)),
  'plugins/mcps': lazyPage(() => import('./pages/Mcps.tsx').then(module => module.Mcps), true),
  developers: lazyPage(() => import('./pages/Developers.tsx').then(module => module.Developers)),
  'developers/diagnostics': lazyPage(() => import('./pages/Diagnostics.tsx').then(module => module.Diagnostics)),
  privacy: lazyPage(() => import('./pages/Privacy.tsx').then(module => module.Privacy)),
  spaces: lazyPage(() => import('./pages/Spaces.tsx').then(module => module.Spaces)),
  shared: lazyPage(() => import('./pages/Shared.tsx').then(module => module.Shared)),
  'live-folders': lazyPage(() => import('./pages/LiveFolders.tsx').then(module => module.LiveFolders)),
  recordings: lazyPage(() => import('./pages/Recordings.tsx').then(module => module.Recordings)),
  routines: lazyPage(() => import('./pages/Routines.tsx').then(module => module.Routines)),
  lasso: lazyPage(() => import('./pages/Lasso.tsx').then(module => module.Lasso), true),
  experiments: lazyPage(() => import('./pages/Experiments.tsx').then(module => module.Experiments)),
  statistics: lazyPage(() => import('./pages/Statistics.tsx').then(module => module.Statistics)),
};
const SkillPage = lazy(() => import('./pages/SkillPage.tsx').then(module => ({default: module.SkillPage})));

const SKILL_PAGE = 'plugins/skills/';
const ROUTINE_PAGE = 'routines/';

/** A routine's address (extension-surfaces.md): one that belongs to a chat opens that chat; any other goes to Routines. */
function RoutineAddress({env, routineId}: {env: Env; routineId: string}) {
  useEffect(() => {
    void env.daemon
      .binding()
      .then(async ({accountId}) => {
        const routine = (await env.daemon.query('routines.get', {accountId, routineId})) as {parentSessionId?: string | null} | null;
        if (routine?.parentSessionId) env.replaceWith(auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(routine.parentSessionId)}`));
        else env.navigate('routines', undefined, 'replace');
      })
      .catch(() => env.navigate('routines', undefined, 'replace'));
  }, [routineId]);
  return <PagePlaceholder />;
}
export const isBuilt = (page: string): boolean => page in VIEWS || page.startsWith(SKILL_PAGE) || page.startsWith(ROUTINE_PAGE);

function CurrentPage({env, page, capabilities}: {env: Env; page: string; capabilities: Capabilities}) {
  const built = VIEWS[page];
  const settings = useSlice(env.settings.settings);
  // A skill's page reads the settings too (whether Aux Code is on), so it loads them without waiting on them.
  const readsSettings = built?.usesDaemonSettings === true || page.startsWith(SKILL_PAGE);
  const read = useLoaded(async () => (readsSettings && !env.settings.settings.get() ? env.settings.load() : undefined), [readsSettings, env.settings]);
  useEffect(() => void (built?.usesDaemonSettings && !env.settings.settings.get() && built.preload?.().catch(() => {})), [built, env.settings]);
  const loading = page === 'experiments/widgets' ? <WidgetLoading env={env} /> : <PagePlaceholder page={page} />;
  if (page.startsWith(SKILL_PAGE)) return <Suspense fallback={loading}><SkillPage env={env} page={page} /></Suspense>;
  if (page.startsWith(ROUTINE_PAGE)) return <RoutineAddress env={env} routineId={decodeURIComponent(page.slice(ROUTINE_PAGE.length))} />;
  if (!built) return <EmptyState title={t('Not rebuilt yet')} description={t('This Settings page is still the app’s own.')} />;
  const View = built.view;
  const waiting = built.usesDaemonSettings && !settings;
  if (waiting && read.failure !== undefined) return <PageFailed failure={read.failure} onRetry={read.retry} />;
  return <Suspense fallback={loading}>{waiting ? loading : <View env={env} capabilities={capabilities} />}</Suspense>;
}

export function SettingsApp({env, page, capabilities, isEmbedded = false}: {env: Env; page: string; capabilities: Capabilities; isEmbedded?: boolean}) {
  const hidden = hiddenPages(capabilities);
  const omittedSections = hiddenSections(capabilities);
  const loadIndex = useMemo(() => {
    let pending: Promise<readonly Entry[]> | undefined;
    return () => pending ??= import('./pages/definitions.ts').then(({PAGES}) => indexOf(PAGES, hidden, omittedSections));
  }, [capabilities]);
  const isHidden = hidden.some(prefix => page === prefix || page.startsWith(`${prefix}/`));
  useEffect(() => void (isHidden && capabilities.isKnown !== false ? env.navigate('general', undefined, 'replace') : undefined), [isHidden, capabilities.isKnown]);
  const title = PAGE_TITLES[page];
  useLayoutEffect(() => void (page.startsWith(SKILL_PAGE) ? undefined : (document.title = settingsTitle(page, title))), [page, title]);
  return (
    <Shell page={page} subpage={page === 'experiments/widgets' || page === 'experiments/webkit' ? env.query.toString() : undefined}
      capabilities={capabilities} loadIndex={loadIndex} isEmbedded={isEmbedded} toaster={env.toaster} focus={env.query.get('focusField') ?? undefined} navigate={env.navigate} open={env.open}>
      {isHidden ? <PagePlaceholder page={page} /> : <CurrentPage key={page} env={env} page={page} capabilities={capabilities} />}
      <SettingsContinue env={env} />
    </Shell>
  );
}

/** Continue in Aux over Settings (Models › a coding agent's menu): a continued chat opens on the Chats page's side. */
function SettingsContinue({env}: {env: Env}) {
  const host = useMemo(() => ({
    daemon: env.daemon, accountId: Number(env.accountId), toaster: env.toaster, subscribe: env.subscribe,
    openChat: (chatId: string) => env.open(auxAddress(`/u/${env.accountId}/tasks/${encodeURIComponent(chatId)}`)),
    showChats: () => env.open(auxAddress(`/u/${env.accountId}/tasks/`)),
  }), [env]);
  return <ContinueHost host={host} />;
}
