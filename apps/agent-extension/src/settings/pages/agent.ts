import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';
export {ALL_NOTIFICATIONS, customSoundName, NOTIFICATION_KINDS, notificationDescription, notificationSummary, SOUND_LIMIT_BYTES, type CompletionSound, type TaskNotifications} from './notifications.ts';
export {ACCESS_MODES, ACTION_CHOICES, asksBeforeActing, FINAL_CONFIRM_KEY, FOLDER_TITLES, grantLine, grantsByChat, pickedFolder, REMEMBER_MODE_KEY, RULE_LISTS, ruleText, siteGrants, withRoot, withoutApproved, withoutRoot, withoutRule, withRule, withSandbox, type Grant, type Permission, type RootList, type Rule, type RuleList} from './permissions.ts';
export {appLine, DEFAULT_IDLE_MINUTES, focusAfterRemoval, groupAllowedApps, IDLE_MINUTES, macAccessRow, type AllowedApp, type MacAccess} from './computer-use.ts';
export {INSTALL_WORDS, RUNTIME_POLL_MS, runtimeRow, type RuntimeJob, type RuntimeRow, type RuntimeStatus} from './developers.ts';

export const KEEP_AWAKE = {title: t('Keep Mac awake while agents work'), description: t('Your Mac won’t sleep on its own while agents work, or for a minute after. The display can still turn off.')};

export const AUTO_CHAT_TITLES = {title: t('Name chats with AI'), description: t('Use an AI model to name new chats from their first message. You can rename a chat at any time.')};

export const AGENT: PageDefinition = {
  page: 'agents',
  title: t('Agent'),
  sections: [
    {title: t('Your agent'), fields: [{title: t('Instructions'), terms: ['system prompt', 'custom instructions', 'AGENTS.md']}, {title: t('Replies')}, {title: t('Cookie banners')}, {title: t('Web search key')}]},
    {
      title: t('Chat'),
      fields: [
        {title: t('Follow-up behavior'), description: t('Queue follow-ups while Aux runs or steer the current run.')},
        AUTO_CHAT_TITLES,
        KEEP_AWAKE,
        {title: t('Suggest next prompt'), description: t('After a Claude Code or Codex turn, show a likely next message in the empty composer. Tab uses it. Each one is a small extra request on your plan.')},
        {title: t('Notifications'), description: t('Manage when Aux alerts you and plays a completion sound.')},
        {title: t('Screen reader announcements'), description: t('Choose what VoiceOver reads as Aux works. Questions and approvals always take priority.')},
      ],
    },
  ],
};

// ---- Your agent (Aux's own block)

export type Agent = {replyStyle?: string; cookieBanners?: string; setupCompleted?: boolean};
export const DEFAULT_AGENT: Agent = {replyStyle: 'balanced', cookieBanners: 'reject', setupCompleted: true};
/** The agent's name in the sentences that say it. */
export const AUX = 'Aux';
export const REPLY_CHOICES = [
  {id: 'concise', label: t('Concise'), detail: t('Leads with the answer and stops there unless you ask for more.')},
  {id: 'balanced', label: t('Balanced'), detail: t('Answers, with the detail the task calls for.')},
  {id: 'detailed', label: t('Detailed'), detail: t('Explains its reasoning, what it checked and what it found.')},
] as const;
export const COOKIE_CHOICES = [
  {id: 'reject', label: t('Reject')},
  {id: 'accept', label: t('Accept')},
  {id: 'ask', label: t('Ask me')},
] as const;
export const SEARCH_KEY_PROVIDER = 'brave-search';

/** AGENTS.md starts with a seeded heading and comment; people see and edit only what follows, and the start is written back as it was. */
const PREAMBLE = /^(?:\s*#[^\n]*\n|\s*<!--[\s\S]*?-->[^\S\n]*\n?)*\s*/;
const DEFAULT_PREAMBLE = '# Agent Rules\n\n';

export function instructionsOf(content: string): {preamble: string; body: string} {
  const head = PREAMBLE.exec(content)?.[0] ?? '';
  return {preamble: head.trim() ? `${head.trimEnd()}\n\n` : DEFAULT_PREAMBLE, body: content.slice(head.length).trimEnd()};
}
export const instructionsFile = (preamble: string, text: string): string => `${preamble}${text.trim()}${text.trim() ? '\n' : ''}`;
