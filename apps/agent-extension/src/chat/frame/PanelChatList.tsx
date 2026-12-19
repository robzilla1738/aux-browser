import {Check} from 'lucide-react';
import {useEffect, useState} from 'react';
import {byDay, titleOf, type ChatItem} from '../../app/chat-row.ts';
import {useMenuClose} from '../composer/view/Menus.tsx';
import {t} from '../../strings/t.ts';

const PAGE = 20;

export default function PanelChatList({currentId, recentChats, onChoose}: {currentId: string | undefined; recentChats(limit: number): Promise<ChatItem[]>; onChoose(chatId: string): void}) {
  const close = useMenuClose();
  const [shown, setShown] = useState(PAGE);
  const [chats, setChats] = useState<ChatItem[] | 'failed'>();
  useEffect(() => {
    let isCurrent = true;
    // One more than shown says whether there are more.
    void recentChats(shown + 1).then(list => isCurrent && setChats(list), () => isCurrent && setChats('failed'));
    return () => void (isCurrent = false);
  }, [shown]);
  if (chats === undefined) return <p className="kit-menu__empty">{t('Loading…')}</p>;
  if (chats === 'failed') return <p className="kit-menu__empty">{t('Couldn’t load chats')}</p>;
  if (!chats.length) return <p className="kit-menu__empty">{t('No chats yet')}</p>;
  return (
    <div className="kit-menu__list">
      {byDay(chats.slice(0, shown), Date.now()).map(group => (
        <div key={group.heading} role="group" aria-label={group.heading}>
          <div className="kit-menu__label">{group.heading}</div>
          {group.chats.map(chat => (
            <button key={chat.id} type="button" className="kit-menu__item" aria-current={chat.id === currentId || undefined} onClick={() => (onChoose(chat.id), close())}>
              <span className="chat-frame__menu-title">{titleOf(chat)}</span>
              {chat.id === currentId ? <Check className="kit-menu__check" size={16} strokeWidth={1.75} aria-hidden /> : null}
            </button>
          ))}
        </div>
      ))}
      {chats.length > shown ? (
        <button type="button" className="kit-menu__item" onClick={() => setShown(shown + PAGE)}>
          {t('Show more')}
        </button>
      ) : null}
    </div>
  );
}
