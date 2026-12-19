// One preference for the header, Settings and every open conversation.
import {TOOL_VISIBILITY_KEY, TOOL_VISIBILITY_MODES} from '../../../../shared/page-storage-keys.ts';
import {setStored, useStored} from '../code/stored.ts';
import {t} from '../../strings/t.ts';

export type VisibilityMode = (typeof TOOL_VISIBILITY_MODES)[number];

export function useVisibilityMode(): VisibilityMode {
  const saved = useStored(TOOL_VISIBILITY_KEY, null);
  return TOOL_VISIBILITY_MODES.find(mode => mode === saved) ?? 'show-all';
}

export const setVisibilityMode = (mode: VisibilityMode) => setStored(TOOL_VISIBILITY_KEY, mode === 'show-all' ? null : mode);

export type VisibilityModeInfo = {
  mode: VisibilityMode;
  label: string;
  shortLabel: string;
  description: string;
};

export function visibilityModes(): readonly VisibilityModeInfo[] {
  return [
    {
      mode: 'show-all',
      label: t('Show all'),
      shortLabel: t('All'),
      description: t('Show every tool call, thought, and intermediate step'),
    },
    {
      mode: 'hide-successful',
      label: t('Hide successful'),
      shortLabel: t('Errors only'),
      description: t('Hide completed tool steps that succeeded; keep active and failed steps'),
    },
    {
      mode: 'hide-all',
      label: t('Hide all'),
      shortLabel: t('No tools'),
      description: t('Hide tool calls and thoughts; keep approvals and answers'),
    },
    {
      mode: 'zen',
      label: t('Zen'),
      shortLabel: t('Zen'),
      description: t('Hide intermediate steps and replies until each turn settles'),
    },
  ];
}
