// Settings → Experiments (Internal) sub-pages: Detect tools and Live tab, the rules without a screen.
import type {Tab} from '../../platform/chrome.ts';
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const FLAGS = [
  {flag: 'kakaotalk', title: 'KakaoTalk', description: t('Read KakaoTalk chats and messages (read-only). macOS only.')},
  {flag: 'auxCode', title: t('Aux Code'), description: t('Use Aux Code on this Mac to run coding work in a separate task.')},
] as const;
export const ONBOARDING = {flag: 'onboarding', title: t('Onboarding'), description: t('Turn on the onboarding skill and its onboarding REPL API.')} as const;
/** The skill Start onboarding runs, and the first message that asks for it. */
export const ONBOARDING_SKILL = 'onboarding';
export const ONBOARDING_MESSAGE = t('Use the onboarding skill to welcome me to Aux and help me set it up.');
export const START = {title: t('Start onboarding'), description: t('Open a new task that runs the onboarding skill.')} as const;
export const DETECT = {title: t('Detect tools'), description: t('Find the services you visit using your last 30 days of browser activity.')} as const;
export const LIVE_TAB_ROW = {title: t('Live tab'), description: t('Show another open tab beside Settings and use it here as it runs.')} as const;

export const DETECT_TOOLS: PageDefinition = {page: 'experiments/detect-tools', title: t('Detect tools'), sections: []};
export const LIVE_TAB: PageDefinition = {
  page: 'experiments/live-tab',
  title: t('Live tab'),
  sections: [{title: t('Live tab'), fields: [{title: t('Tab to attach')}]}],
};

/** The whole object with one flag changed; flags the page does not know are kept. */
export type DetectedApps = {apps: {host: string; score: number; activeDays: number}[]; scannedVisits: number; window: {days: number}; droppedHosts: number};

export const appTooltip = (app: DetectedApps['apps'][number]): string => t('{1} · score {2} · {3} active days', app.host, app.score, app.activeDays);

/** assumed wording: the spec says what the line gives (services, visits, days, hosts dropped), not its words. */
export const detectSummary = (found: DetectedApps): string => t('{1} services from {2} visits over {3} days. {4} hosts dropped.', found.apps.length, found.scannedVisits.toLocaleString('en-US'), found.window.days, found.droppedHosts.toLocaleString('en-US'));

/** An open tab as chrome.tabs gives it. */
export type OpenTab = Pick<Tab, 'id' | 'url' | 'title' | 'active' | 'discarded'>;

/** The tabs the live tab section offers: web addresses only, never this tab, the active one or a discarded one. */
export const attachableTabs = (tabs: readonly OpenTab[], selfId: number | undefined): (OpenTab & {id: number; url: string})[] =>
  tabs.filter((tab): tab is OpenTab & {id: number; url: string} => tab.id !== undefined && tab.id !== selfId && !tab.active && !tab.discarded && /^https?:\/\//.test(tab.url ?? ''));
