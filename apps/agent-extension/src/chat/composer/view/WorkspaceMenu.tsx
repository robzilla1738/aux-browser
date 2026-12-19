/* See THIRD_PARTY.md for applicable source credits. */
import {Check, GitBranchPlus, Laptop, type LucideIcon} from 'lucide-react';
import {MenuShortcut, menuShortcutAttrs} from '../../../kit/menu-keys.ts';
import {Spinner} from '../../../settings/kit/Kit.tsx';
import {t} from '../../../strings/t.ts';
import type {Workspace} from '../draft-store.ts';
import {Menu} from './Menus.tsx';

const WORKSPACES: {workspace: Workspace; label: string; hint: string; icon: LucideIcon; shortcutKey: string}[] = [
  {workspace: 'local', label: t('Local'), hint: t('Works in the folder itself.'), icon: Laptop, shortcutKey: 'l'},
  {workspace: 'worktree', label: t('New worktree'), hint: t('Starts on a branch of its own, in a worktree of its own.'), icon: GitBranchPlus, shortcutKey: 'w'},
];

export function WorkspaceMenu({workspace, isMaking, isCompact = false, onChange}: {workspace: Workspace; isMaking: boolean; isCompact?: boolean; onChange(workspace: Workspace): void}) {
  const current = WORKSPACES.find(option => option.workspace === workspace) ?? WORKSPACES[0]!;
  if (isMaking)
    return (
      <span className="kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--workspace" role="status" title={t('Making the worktree…')}>
        <Spinner />
        {isCompact ? <span className="kit-visually-hidden">{t('Making the worktree…')}</span> : <span className="composer-trigger__label">{t('Making worktree…')}</span>}
      </span>
    );
  return (
    <Menu label={current.label} icon={current.icon} isCompact={isCompact} title={current.hint} width={248} triggerClassName="kit-button kit-button--ghost kit-button--xs kit-button--pill composer-trigger composer-trigger--workspace">
      <div className="kit-menu__label">{t('Start in')}</div>
      <div role="radiogroup" aria-label={t('Start in')}>
        {WORKSPACES.map(option => (
          <button key={option.workspace} type="button" role="radio" aria-checked={option.workspace === workspace} className="kit-menu__item" title={option.hint} {...menuShortcutAttrs(option.shortcutKey)} onClick={() => onChange(option.workspace)}>
            <option.icon size={16} strokeWidth={1.75} aria-hidden />
            {option.label}
            {option.workspace === workspace ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
            <MenuShortcut shortcutKey={option.shortcutKey} />
          </button>
        ))}
      </div>
    </Menu>
  );
}
