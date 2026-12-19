import {Columns2} from 'lucide-react';
import {useEffect, useState, useSyncExternalStore} from 'react';
import type {Chat} from '../session/store.ts';
import {t, tSense} from '../../strings/t.ts';
import {compareGroupOf} from './compare.ts';

/** Where a chat that was one of several leads back to them all: how many of the group are not archived, and opening it. */
export type CompareLinkHost = {count(groupId: string): Promise<number>; open(groupId: string): void};

/** A chat sent to several models at once: "3 models", which opens them side by side. Absent once it is the only one left. */
export function CompareLink({chat, host}: {chat: Chat; host: CompareLinkHost}) {
  const groupId = useSyncExternalStore(chat.session.subscribe, () => compareGroupOf(chat.session.get()));
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!groupId) return setCount(0);
    let isCurrent = true;
    void host.count(groupId).then(read => isCurrent && setCount(read), () => {});
    return () => void (isCurrent = false);
  }, [groupId]);
  if (!groupId || count < 2) return null;
  return (
    <button type="button" className="compare-link" title={t('See the answers side by side')} onClick={() => host.open(groupId)}>
      <Columns2 size={14} strokeWidth={1.75} aria-hidden />
      {tSense('count', '{1} models', count)}
    </button>
  );
}
