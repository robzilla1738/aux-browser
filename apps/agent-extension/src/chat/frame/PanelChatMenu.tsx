import {lazy, Suspense} from 'react';
import type {ChatItem} from '../../app/chat-row.ts';
import {Menu} from '../composer/view/Menus.tsx';
import {t} from '../../strings/t.ts';

const loadPanelChatList = () => import('./PanelChatList.tsx');
const PanelChatList = lazy(loadPanelChatList);

export function PanelChatMenu({title, currentId, recentChats, onChoose}: {title: string | undefined; currentId: string | undefined; recentChats(limit: number): Promise<ChatItem[]>; onChoose(chatId: string): void}) {
  return (
    <Menu label={title ?? t('Chats')} width={240} maxHeight={420} onPreload={() => void loadPanelChatList()} triggerClassName={`kit-button kit-button--ghost kit-button--sm chat-frame__menu${title ? '' : ' chat-frame__menu--empty'}`}>
      <Suspense fallback={<p className="kit-menu__empty">{t('Loading…')}</p>}>
        <PanelChatList currentId={currentId} recentChats={recentChats} onChoose={onChoose} />
      </Suspense>
    </Menu>
  );
}
