// Settings and open chats share the same local choices. Subscribe once per transcript, independent of its length.
import {createContext, useMemo, useSyncExternalStore} from 'react';
import {MESSAGE_DETAILS, messageDetailKey, type MessageDetail} from '../../../../shared/page-storage-keys.ts';
import {readStored, setStored, subscribeStored} from '../code/stored.ts';

const visible = () => MESSAGE_DETAILS.map(key => readStored(messageDetailKey(key), null) === '1' ? '1' : '0').join('');
export function useMessageDetails(): ReadonlySet<MessageDetail> {
  const flags = useSyncExternalStore(subscribeStored, visible, () => '');
  return useMemo(() => new Set(MESSAGE_DETAILS.filter((_, i) => flags[i] === '1')), [flags]);
}
export const setMessageDetail = (key: MessageDetail, shown: boolean) => setStored(messageDetailKey(key), shown ? '1' : null);

export const MessageDetailsContext = createContext<ReadonlySet<MessageDetail>>(new Set());
type FinalDetails = {
  state: readonly [boolean, (open: boolean) => void];
  work: string | undefined;
};
export const FinalDetailsContext = createContext<FinalDetails | undefined>(undefined);
