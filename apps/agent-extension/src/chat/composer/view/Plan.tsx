// An accepted plan can be built from the composer's Plan mode menu.
import {Play} from 'lucide-react';
import {useState, useSyncExternalStore} from 'react';
import type {Chat} from '../../session/store.ts';
import {MenuShortcut, menuShortcutAttrs} from '../../../kit/menu-keys.ts';
import {useMenuClose} from './Menus.tsx';
import {isPlanReady} from '../plan.ts';
import {t} from '../../../strings/t.ts';

export function BuildPlanItem({chat}: {chat: Chat}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const messages = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().stream.messages);
  const close = useMenuClose();
  const [isBuilding, setBuilding] = useState(false);
  if (!isPlanReady(session, messages)) return null;
  const build = () => {
    setBuilding(true);
    void chat.buildPlan().finally(() => {
      setBuilding(false);
      close();
    });
  };
  return (
    <button type="button" className="kit-menu__item" disabled={isBuilding} aria-busy={isBuilding} {...menuShortcutAttrs('b')} onClick={build}>
      <Play size={16} strokeWidth={1.75} aria-hidden />
      {t('Build')}
      <MenuShortcut shortcutKey="b" />
    </button>
  );
}
