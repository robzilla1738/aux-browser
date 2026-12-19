import {t} from '../strings/t.ts';

export const joinTitle = (...segments: readonly string[]): string => segments.join('  ›  ');

/** A Settings page's tab title: Memory's pages share one, Skills & MCPs names its tab, a skill its own name. */
export function settingsTitle(page: string, title: string | undefined, skillName?: string): string {
  if (page.startsWith('memories')) return joinTitle(t('Settings'), t('Memory'));
  if (page === 'plugins/skills') return joinTitle(t('Settings'), t('Skills & MCPs'), t('Skills'));
  if (page === 'plugins/agents') return joinTitle(t('Settings'), t('Skills & MCPs'), t('Agents'));
  if (page === 'plugins/mcps') return joinTitle(t('Settings'), t('Skills & MCPs'), t('MCPs'));
  if (skillName !== undefined) return joinTitle(t('Settings'), t('Skills & MCPs'), skillName);
  if (page === 'experiments/detect-tools') return joinTitle(t('Settings'), t('Experiments'), t('Detect tools'));
  if (page === 'experiments/live-tab') return joinTitle(t('Settings'), t('Experiments'), t('Live tab'));
  return title ? joinTitle(t('Settings'), title) : t('Settings');
}
