// Branches and checkpoints: the forks this chat belongs to, from the first chat down, to switch
// between; and its turns, which of them have a file checkpoint, to rewind to or fork from.
import {GitBranch} from 'lucide-react';
import {useEffect, useId, useState, useSyncExternalStore, type CSSProperties} from 'react';
import {moveBetweenTabs} from '../../kit/tabs.ts';
import {Dialog, Spinner} from '../../settings/kit/Kit.tsx';
import {ago} from '../../settings/pages/shared.ts';
import {t} from '../../strings/t.ts';
import type {Chat, ListedSession} from '../session/store.ts';
import {RewindPreviewDialog} from './RewindPreviewDialog.tsx';

export type LineageRow = {id: string; title: string; depth: number; updatedAt?: string | number | null; isCurrent: boolean};

const timeOf = (at: string | number | null | undefined) => (at === null || at === undefined ? 0 : new Date(at).getTime() || 0);

/** The forks connected to `currentId`: up its `branchedFrom` to the first chat, then every chat forked from that one and
 * from those, depth first, each chat's forks oldest first. The current chat is kept when the list left it out. */
export function forkLineage(chats: readonly ListedSession[], current: ListedSession): LineageRow[] {
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  if (!byId.has(current.id)) byId.set(current.id, current);
  const forks = new Map<string, ListedSession[]>();
  for (const chat of byId.values()) if (chat.branchedFrom && byId.has(chat.branchedFrom)) forks.set(chat.branchedFrom, [...(forks.get(chat.branchedFrom) ?? []), chat]);
  let root = byId.get(current.id)!;
  for (const seen = new Set([root.id]); root.branchedFrom && byId.has(root.branchedFrom) && !seen.has(root.branchedFrom); seen.add(root.id)) root = byId.get(root.branchedFrom)!;
  const rows: LineageRow[] = [];
  const visit = (chat: ListedSession, depth: number, seen: Set<string>) => {
    if (seen.has(chat.id)) return;
    seen.add(chat.id);
    rows.push({id: chat.id, title: chat.title?.trim() || '', depth, ...(chat.updatedAt !== undefined ? {updatedAt: chat.updatedAt} : {}), isCurrent: chat.id === current.id});
    for (const fork of [...(forks.get(chat.id) ?? [])].sort((a, b) => timeOf(a.updatedAt) - timeOf(b.updatedAt))) visit(fork, depth + 1, seen);
  };
  visit(root, 0, new Set());
  return rows;
}

const TABS = ['branches', 'checkpoints'] as const;
type Tab = (typeof TABS)[number];

function Branches({chat, openChat, onClose}: {chat: Chat; openChat: ((id: string) => void) | undefined; onClose(): void}) {
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  const [rows, setRows] = useState<LineageRow[]>();
  const [isForking, setForking] = useState(false);
  const sessionId = session?.id;
  useEffect(() => {
    if (!session) return;
    let isOpen = true;
    void chat.listChats().then(chats => void (isOpen && setRows(forkLineage(chats, {id: session.id, title: session.title ?? null, branchedFrom: session.branchedFrom ?? null}))));
    return () => void (isOpen = false);
  }, [chat, sessionId]);
  const fork = async () => {
    setForking(true);
    const id = await chat.fork();
    setForking(false);
    if (id && openChat) (onClose(), openChat(id));
  };
  if (!rows) return <p className="fork-tree__empty" role="status"><Spinner />{t('Loading…')}</p>;
  return (
    <>
      <ul className="fork-tree__list" aria-label={t('Branches')}>
        {rows.map(row => (
          <li key={row.id}>
            <button type="button" className="fork-tree__row" style={{'--aux-fork-depth': row.depth} as CSSProperties} aria-current={row.isCurrent || undefined} disabled={row.isCurrent || !openChat} onClick={() => (onClose(), openChat?.(row.id))}>
              <GitBranch size={14} strokeWidth={1.75} aria-hidden />
              <span className="fork-tree__title" title={row.title || t('Untitled chat')}>{row.title || t('Untitled chat')}</span>
              {row.isCurrent ? <span className="fork-tree__meta">{t('Current')}</span> : null}
              {row.updatedAt ? <span className="fork-tree__meta">{ago(new Date(row.updatedAt).toISOString(), Date.now())}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      {rows.length === 1 ? <p className="fork-tree__empty">{t('This chat has no forks yet.')}</p> : null}
      {openChat && chat.canFork() ? (
        <button type="button" className="kit-button kit-button--outline kit-button--sm fork-tree__fork" aria-busy={isForking} disabled={isForking} onClick={() => void fork()}>
          <GitBranch size={14} strokeWidth={1.75} aria-hidden />
          {t('Fork from latest')}
        </button>
      ) : null}
    </>
  );
}

function Checkpoints({chat, openChat, onRewind, onClose}: {chat: Chat; openChat: ((id: string) => void) | undefined; onRewind(key: string): void; onClose(): void}) {
  const rows = useSyncExternalStore(chat.transcript.subscribe, () => chat.transcript.get().rows);
  const [checkpointed, setCheckpointed] = useState<Set<string>>();
  const [forking, setForking] = useState<string>();
  useEffect(() => {
    let isOpen = true;
    void chat.checkpoints().then(found => void (isOpen && setCheckpointed(new Set(found.flatMap(each => (each.messageKey ? [each.messageKey] : []))))), () => void (isOpen && setCheckpointed(new Set())));
    return () => void (isOpen = false);
  }, [chat]);
  const turns = rows.flatMap(row => (row.type === 'user-message' && row.steering === undefined ? [{key: row.key, text: row.text.trim().replace(/\s+/g, ' ')}] : [])).reverse();
  if (!checkpointed) return <p className="fork-tree__empty" role="status"><Spinner />{t('Loading…')}</p>;
  if (!turns.length) return <p className="fork-tree__empty">{t('No turns yet.')}</p>;
  const fork = async (key: string) => {
    setForking(key);
    const id = await chat.fork(key);
    setForking(undefined);
    if (id && openChat) (onClose(), openChat(id));
  };
  return (
    <ul className="fork-tree__list" aria-label={t('Checkpoints')}>
      {turns.map(turn => (
        <li key={turn.key} className="fork-tree__turn">
          <div className="fork-tree__turn-body">
            <span className="fork-tree__title" title={turn.text}>{turn.text || t('Attachments only')}</span>
            <span className="fork-tree__meta">{checkpointed.has(turn.key) ? t('Files and conversation') : t('Conversation only')}</span>
          </div>
          <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => onRewind(turn.key)}>{t('Rewind…')}</button>
          {openChat ? <button type="button" className="kit-button kit-button--ghost kit-button--xs" aria-busy={forking === turn.key} disabled={forking !== undefined} onClick={() => void fork(turn.key)}>{t('Fork here')}</button> : null}
        </li>
      ))}
    </ul>
  );
}

export function ForkTreeDialog({chat, openChat, onClose}: {chat: Chat; openChat?: ((id: string) => void) | undefined; onClose(): void}) {
  const [tab, setTab] = useState<Tab>('branches');
  const [rewinding, setRewinding] = useState<string>();
  const id = useId();
  if (rewinding) return <RewindPreviewDialog chat={chat} messageKey={rewinding} onClose={onClose} />;
  const words: Record<Tab, string> = {branches: t('Branches'), checkpoints: t('Checkpoints')};
  return (
    <Dialog title={t('Branches and checkpoints')} isOpen width={560} onClose={onClose}
      footer={<button type="button" className="kit-button kit-button--secondary" onClick={onClose}>{t('Done')}</button>}>
      <div className="fork-tree__tabs" role="tablist" aria-label={t('Branches and checkpoints')} onKeyDown={event => moveBetweenTabs(event, TABS, tab, setTab)}>
        {TABS.map(each => (
          <button key={each} type="button" role="tab" id={`${id}-${each}`} aria-controls={`${id}-${each}-panel`} aria-selected={tab === each} tabIndex={tab === each ? 0 : -1} onClick={() => setTab(each)}>
            {words[each]}
          </button>
        ))}
      </div>
      <div className="fork-tree__panel" role="tabpanel" id={`${id}-${tab}-panel`} aria-labelledby={`${id}-${tab}`}>
        {tab === 'branches' ? <Branches chat={chat} openChat={openChat} onClose={onClose} /> : <Checkpoints chat={chat} openChat={openChat} onRewind={setRewinding} onClose={onClose} />}
      </div>
    </Dialog>
  );
}
