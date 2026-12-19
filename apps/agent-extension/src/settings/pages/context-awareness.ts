// Settings → Memory → Context Awareness, the rules without a screen.
import type {PageDefinition} from '../search.ts';
import {t} from '../../strings/t.ts';

export type ContextRule = {scope: 'app' | 'url' | (string & {}); behavior: string; bundleId?: string; urlDomain?: string};
export type ContextAwarenessSettings = {
  enabled: boolean;
  pausedUntil: number | null;
  rules: ContextRule[];
  retentionDays: number;
  captureTypedText: boolean;
  screenOcr: boolean;
  summaryModel?: unknown;
};

export const CONTEXT_AWARENESS_PAGE = 'experiments/context-awareness';

export const CONTEXT_AWARENESS: PageDefinition = {
  page: CONTEXT_AWARENESS_PAGE,
  title: t('Context Awareness'),
  terms: ['screen', 'ocr', 'activity'],
  sections: [
    {title: t('Capture'), fields: [
      {title: t('Capture activity'), description: t('Let Aux understand what you are doing so it can answer questions about your work. Activity is stored encrypted on this Mac.')},
      {title: t('Pause capture'), description: t('Pause capture temporarily or indefinitely.')},
      {title: t('Capture typed text'), description: t('Include what you type when it is not a password or other secure field.')},
      {title: t('Screen OCR'), description: t('Read text from windows that do not expose it to accessibility.')},
      {title: t('Keep activity'), description: t('How long captured activity stays on this Mac.')},
    ]},
    {title: t('Permissions'), fields: [
      {title: t('Accessibility')},
      {title: t('Screen Recording')},
      {title: t('macOS permissions'), description: t('Aux needs these permissions to observe apps outside the browser.')},
    ]},
    {title: t('Privacy'), fields: [
      {title: t('Block an app'), description: t('Choose an app Aux never observes.')},
      {title: t('Block a website'), description: t('Choose a website Aux never observes.')},
    ]},
    {title: t('Data'), fields: [
      {title: t('Clear today'), description: t('Delete today’s captured activity from this Mac.')},
      {title: t('Clear all activity'), description: t('Delete every captured activity record from this Mac.')},
    ]},
  ],
};

export const withContextDefaults = (value: Partial<ContextAwarenessSettings> | undefined): ContextAwarenessSettings => ({
  enabled: value?.enabled === true,
  pausedUntil: value?.pausedUntil ?? null,
  rules: Array.isArray(value?.rules) ? value.rules : [],
  retentionDays: Math.min(30, Math.max(1, Math.trunc(value?.retentionDays ?? 14))),
  captureTypedText: value?.captureTypedText !== false,
  screenOcr: value?.screenOcr !== false,
  ...(value?.summaryModel !== undefined ? {summaryModel: value.summaryModel} : {}),
});

export const blockedRules = (settings: ContextAwarenessSettings): ContextRule[] => settings.rules.filter(rule => rule.behavior === 'do_not_observe');
export const withoutRule = (settings: ContextAwarenessSettings, removed: ContextRule): ContextAwarenessSettings => ({
  ...settings,
  rules: settings.rules.filter(rule => rule.scope !== removed.scope || rule.behavior !== removed.behavior || rule.bundleId !== removed.bundleId || rule.urlDomain !== removed.urlDomain),
});
export const withRule = (settings: ContextAwarenessSettings, added: ContextRule): ContextAwarenessSettings => ({
  ...settings,
  rules: [...settings.rules.filter(rule => rule.scope !== added.scope || rule.bundleId !== added.bundleId || rule.urlDomain !== added.urlDomain), added],
});

export const isDomain = (value: string): boolean => /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value.trim());
export const retentionOptions = (saved: number): number[] => [...new Set([7, 14, 21, 30, saved])].sort((a, b) => a - b);
export const retentionLabel = (days: number): string => (days === 1 ? t('1 day') : t('{1} days', days));
