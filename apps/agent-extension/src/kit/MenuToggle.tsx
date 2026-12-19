import type {ReactNode} from 'react';
import {t} from '../strings/t.ts';

/** The whole edge row dismisses the menu. Keep the original control under the pointer. */
export function MenuToggle({label, icon, chip}: {label: string; icon: ReactNode; chip?: string | undefined}) {
  return (
    <button type="button" className="kit-menu__toggle" aria-label={t('Close')}
      onClick={e => e.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover()}>
      <span className={chip}>{icon}</span>{!chip && <span>{label}</span>}
    </button>
  );
}
