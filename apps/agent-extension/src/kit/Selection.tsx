import './selection.css';
import {CheckCheck, X} from 'lucide-react';
import type {ReactNode} from 'react';
import type {GroupState} from './selection.ts';
import {t} from '../strings/t.ts';

/** A row's checkbox, or a group's, which is half-set while only some of its rows are chosen. It is always in the row, so
 * its room opens and closes smoothly (selection.css), and is disabled outside the mode, so nothing reaches it there. */
export function SelectionCheck({label, state, isOn, onPress}: {label: string; state: GroupState; isOn: boolean; onPress(keys: {shiftKey?: boolean; metaKey?: boolean}): void}) {
  return <input type="checkbox" className="kit-checkbox kit-selection-check" aria-label={label} disabled={!isOn} checked={state === 'all'} ref={box => void (box && (box.indeterminate = state === 'some'))} onChange={event => onPress(event.nativeEvent as MouseEvent)} />;
}

export type BarAction = {label: string; icon: ReactNode; isDestructive?: boolean; onPress(): void};

/** The bar: how many are chosen (read out as it changes), Select all, the page's actions, and Cancel. In a narrow list
 * each button is its icon alone, under the same name. */
export function SelectionBar({label, count, isBusy, actions, onSelectAll, onCancel}: {label: string; count: number; isBusy: boolean; actions: readonly BarAction[]; onSelectAll(): void; onCancel(): void}) {
  return (
    <div className="kit-selection">
      <div className="kit-selection-bar" role="toolbar" aria-label={label} aria-busy={isBusy}>
        <span className="kit-selection-bar__count" role="status" aria-live="polite">
          {t('{1} selected', count)}
        </span>
        <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-selection-bar__quiet" aria-label={t('Select all')} title={t('Select all')} onClick={onSelectAll}>
          <CheckCheck size={16} strokeWidth={1.75} aria-hidden />
          <span>{t('Select all')}</span>
        </button>
        {actions.map(action => (
          <button key={action.label} type="button" className={action.isDestructive ? 'kit-button kit-button--destructive kit-button--sm' : 'kit-button kit-button--default kit-button--sm'} aria-label={action.label} title={action.label} disabled={isBusy || !count} onClick={action.onPress}>
            {action.icon}
            <span>{action.label}</span>
          </button>
        ))}
        <button type="button" className="kit-button kit-button--ghost kit-button--sm kit-selection-bar__quiet" aria-label={t('Cancel')} title={t('Cancel')} onClick={onCancel}>
          <X size={16} strokeWidth={1.75} aria-hidden />
          <span>{t('Cancel')}</span>
        </button>
      </div>
    </div>
  );
}
