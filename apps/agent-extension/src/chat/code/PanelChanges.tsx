// The agent panel's line for a coding chat: its changed files and lines over the composer, read
// as the Code card reads them (`code.status`, then `code.changes` when the turn moves); pressing it opens the chat's full
// page at Changes. The panel takes the chat's code actions too (chat-actions.ts), each opening the full page at its place.
import {FileDiff} from 'lucide-react';
import {useEffect, useMemo, useRef} from 'react';
import type {Daemon} from '../../platform/daemon.ts';
import type {Subscribe} from '../../platform/event-bus.ts';
import {CODE_OPENINGS, type CodeOpening} from '../../app/chat-row.ts';
import {useChatActions} from '../chat-actions.ts';
import {t} from '../../strings/t.ts';
import type {Changes, CodeStatus} from './code.ts';
import {codeApi, invalidateCode, useCode} from './data.ts';
import {LineCounts} from './LineCounts.tsx';
import {codePollDelay} from './poll.ts';

export function PanelChanges({daemon, accountId, sessionId, isBusy, subscribe, onOpen}: {
  daemon: Pick<Daemon, 'query' | 'mutate'>; accountId: number; sessionId: string; isBusy: boolean; subscribe: Subscribe; onOpen(action: CodeOpening): void;
}) {
  const api = useMemo(() => codeApi(daemon, accountId, sessionId), [daemon, accountId, sessionId]);
  const seen = useRef<{mark?: string; since?: number}>({});
  const status = useCode<CodeStatus>(api, sessionId, 'status', {}, {staleTime: 2_000, refetchOnFocus: data => data?.repo !== false, poll: read => codePollDelay(read, seen.current, isBusy, 0, Date.now())}).data;
  const isCoding = !!(status?.repo || status?.missing);
  const changes = useCode<Changes>(api, sessionId, 'changes', {}, {staleTime: 30_000, enabled: !!status?.repo}).data;
  // As the card does: the changes are read again when the turn moves, and the status at once when the folder changes.
  const turnKey = status?.repo ? `${status.checkpoint?.at ?? 0}|${status.fingerprint}|${isBusy}` : null;
  const lastTurn = useRef(turnKey);
  useEffect(() => {
    if (lastTurn.current && turnKey && lastTurn.current !== turnKey) invalidateCode(sessionId, ['changes']);
    lastTurn.current = turnKey;
  }, [sessionId, turnKey]);
  useEffect(() => {
    return subscribe(['code:changed'], ({data}) => void (data.sessionId === sessionId && invalidateCode(sessionId, ['status'])));
  }, [sessionId, subscribe]);
  useChatActions(sessionId, isCoding ? Object.fromEntries(CODE_OPENINGS.map(action => [action, () => onOpen(action)])) : {});
  const files = changes?.files ?? [];
  if (!status?.repo || !files.length) return null;
  const sum = (key: 'added' | 'removed') => files.reduce((total, file) => total + (file[key] ?? 0), 0);
  const count = files.length === 1 ? t('1 file') : t('{1} files', files.length);
  return (
    <button type="button" className="code-panel-changes" title={t('Open Changes')} onClick={() => onOpen('changes')}>
      <FileDiff size={14} strokeWidth={1.75} aria-hidden />
      <span>{count}</span>
      <LineCounts added={sum('added')} removed={sum('removed')} />
    </button>
  );
}
