// Settings → Computer Use: background browser tabs, Mac apps automation, macOS permissions, and Messages access. No DOM.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export const COMPUTER_USE: PageDefinition = {
  page: 'computer-use',
  title: t('Computer Use'),
  terms: ['background browsing', 'mac apps', 'accessibility', 'screen recording', 'cursor', 'clicks', 'imessage', 'messages'],
  sections: [
    {
      title: t('Browser'),
      fields: [
        {title: t('Background browsing'), description: t('Let agents work in background browser tabs. Each chat’s access permissions still apply.')},
        {title: t('Clean up agent tabs'), description: t('Automatically close tabs Aux used for tasks')},
      ],
    },
    {
      title: t('Mac apps'),
      fields: [
        {title: t('Work in Mac apps'), description: t('Let agents open and use other Mac apps in the background. They ask before using each app unless the chat has Full access and acts without asking.')},
        // Shown while Work in Mac apps is on; a search for it lands on the section either way.
        {title: t('macOS permissions')},
        {title: t('Allowed apps'), description: t('Agents ask before they first use an app in each chat, unless it has Full access and acts without asking. Apps they use show here, and you can remove them.')},
        {title: t('When an agent needs you'), description: t('For a sign-in, a code or anything only you can do, the agent stops and asks you. It never moves your pointer or takes your keyboard.')},
        {title: t('Animate clicks'), description: t('Aux’s cursor glides to each control before it acts. Off, the cursor jumps there, and a run of clicks is several times faster.')},
        {title: t('Messages access'), description: t('Let Aux read your iMessages and send messages you approve.')},
      ],
    },
  ],
};

export const IDLE_MINUTES = [
  {value: 5, label: t('After 5 min')},
  {value: 10, label: t('After 10 min')},
  {value: 15, label: t('After 15 min')},
  {value: 30, label: t('After 30 min')},
  {value: 60, label: t('After an hour')},
  {value: 120, label: t('After 2 hours')},
] as const;

export const DEFAULT_IDLE_MINUTES = 15;

export type AllowedApp = {bundleId: string; chat: string; app: string};

export function groupAllowedApps(grants: AllowedApp[]) {
  const apps = new Map<string, {bundleId: string; name: string; chats: Set<string>}>();
  for (const {bundleId, app, chat} of grants) {
    let group = apps.get(bundleId);
    if (!group) apps.set(bundleId, group = {bundleId, name: app || bundleId, chats: new Set()});
    group.chats.add(chat);
  }
  return [...apps.values()];
}

/** `chats`: the chats an app is allowed in; `*` is "Do not ask again" for every chat (computer/mac-apps.mjs). */
export function appLine(chats: ReadonlySet<string>): string {
  if (chats.has('*')) return t('Allowed in every chat.');
  return chats.size === 1 ? t('Allowed in 1 chat. Agents in other chats still ask first.') : t('Allowed in {1} chats. Agents in other chats still ask first.', chats.size);
}

/** Where focus goes after an app is removed: the next Remove, else the previous, else the Work in Mac apps switch. */
export const focusAfterRemoval = (count: number, removed: number): number | 'switch' => (removed < count - 1 ? removed : removed > 0 ? removed - 1 : 'switch');

export type MacAccess = {available?: boolean; accessibility?: boolean; screenRecording?: boolean};

export function macAccessRow(access: MacAccess | undefined): {description: string; isAllowed: boolean} | undefined {
  if (!access?.available) return undefined;
  if (!access.accessibility) return {description: t('Agents can’t work in Mac apps until you allow Aux Computer Use in System Settings.'), isAllowed: false};
  if (!access.screenRecording) return {description: t('Allow Screen Recording to watch agents work in an app, and to let them look at its window.'), isAllowed: false};
  return {description: t('Aux Computer Use can read and control apps and show you the window it works in.'), isAllowed: true};
}
