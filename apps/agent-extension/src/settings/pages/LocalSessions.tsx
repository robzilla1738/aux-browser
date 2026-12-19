import {useEffect, useMemo, useState} from 'react';
import {ArrowUpRight, RefreshCw} from 'lucide-react';
import {CHANGED_EVENT, continueAddress, sessionCount, toolName, turnCount} from '../../continue/native-sessions.ts';
import {auxAddress} from '../../platform/pages.ts';
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {Failed, Select, Skeleton} from '../kit/Kit.tsx';

type Session = {
  key: string; source: string; title: string; model?: string; folder?: string; lastActive: number;
  turns: number; tokens?: number; chatId?: string;
};
type Inventory = {state: 'scanning' | 'ready'; sessions: Session[]; tools: {label: string; error?: {reason: string}}[]};
const label = (source: string) => source === 'aux' ? 'Aux' : toolName(source);
const date = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
const PAGE = 40;

export function LocalSessions({env}: {env: Env}) {
  const [inventory, setInventory] = useState<Inventory>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [source, setSource] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('recent');
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    let current = true;
    let version = 0;
    let timer: ReturnType<typeof setTimeout>;
    const read = async (rescan = false) => {
      const mine = ++version;
      try {
        const {accountId} = await env.daemon.binding();
        const next = await env.daemon.query('nativeSessions.inventory', {accountId, refresh: rescan}) as Inventory;
        if (!current || version !== mine) return;
        if (!Array.isArray(next.sessions)) throw Error('Missing session inventory');
        setInventory(next);
        setError(false);
        if (next.state === 'scanning') schedule(1200);
      } catch {
        if (current && version === mine) setError(true);
      }
    };
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void read(), ms);
    };
    const unsubscribe = env.subscribe?.([CHANGED_EVENT], () => schedule(350));
    void read(refresh > 0);
    return () => { current = false; clearTimeout(timer); unsubscribe?.(); };
  }, [env.daemon, env.subscribe, refresh]);

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (inventory?.sessions ?? []).filter(row => (!source || source === row.source) &&
      (!needle || [row.title, row.model, row.folder, label(row.source)].some(value => value?.toLocaleLowerCase().includes(needle))))
      .sort((a, b) => {
        if (sort === 'oldest') return a.lastActive - b.lastActive;
        if (sort === 'title') return a.title.localeCompare(b.title);
        if (sort === 'turns' && a.turns !== b.turns) return b.turns - a.turns;
        if (sort === 'tokens' && a.tokens !== b.tokens) return (b.tokens ?? -1) - (a.tokens ?? -1);
        return b.lastActive - a.lastActive;
      });
  }, [inventory, query, sort, source]);
  const sources = [...new Set(['aux', ...(inventory?.sessions ?? []).map(row => row.source)])];
  const retry = () => setRefresh(value => value + 1);
  const empty = query.trim() || source ? t('No matching sessions') : t('No local sessions yet');

  return (
    <>
      <div className="settings-usage__filters settings-local-filters">
        <input type="search" className="kit-input" value={query} placeholder={t('Search sessions')} title={t('Search sessions, folders or models')} aria-label={t('Search sessions')} onChange={event => {setQuery(event.target.value); setLimit(PAGE);}} />
        <Select isSmall label={t('Source')} value={source} options={[{value: '', label: t('All sessions')}, ...sources.map(value => ({value, label: label(value)}))]} onChange={value => {setSource(value); setLimit(PAGE);}} />
        <Select isSmall label={t('Sort by')} value={sort} options={[{value: 'recent', label: t('Recent first')}, {value: 'oldest', label: t('Oldest first')}, {value: 'title', label: t('Title')}, {value: 'turns', label: t('Most turns')}, {value: 'tokens', label: t('Most tokens')}]} onChange={setSort} />
        <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={retry} title={t('Refresh')} aria-label={t('Refresh')}>
          <RefreshCw size={14} aria-hidden /><span>{t('Refresh')}</span>
        </button>
      </div>
      {error ? <Failed title={t('Could not load sessions.')} onRetry={retry} /> : !inventory ? <Skeleton width="100%" height={160} /> : (
        <>
          <div className="settings-usage__quiet" role="status">
            {inventory.state === 'ready' && !visible.length ? empty : <>
              {sessionCount(visible.length)} · {inventory.state === 'scanning' ? t('Looking for sessions…') : t('Token counts are available for Aux chats with recorded usage.')}
            </>}
          </div>
          {inventory.tools.map(tool => tool.error ? <p key={tool.label} role="alert">{tool.label} · {tool.error.reason}</p> : null)}
          <div>
            {visible.slice(0, limit).map(row => (
              <a className="settings-local-session" key={row.source + ':' + row.key}
                href={row.chatId ? auxAddress(`/u/${env.accountId}/tasks/${encodeURIComponent(row.chatId)}`) : continueAddress(env.accountId, {session: row.key, folder: row.folder})}>
                <span>
                  <strong title={row.title}>{row.title}</strong>
                  <span className="settings-usage__quiet" title={row.folder}>{[label(row.source), row.model, row.folder?.split('/').at(-1)].filter(Boolean).join(' · ')}</span>
                </span>
                <span>
                  <time>{date.format(row.lastActive)}</time>
                  <span className="settings-usage__quiet">{turnCount(row.turns)}{row.tokens != null ? ' · ' + t('{1} tokens', row.tokens.toLocaleString()) : null}</span>
                </span>
                <ArrowUpRight size={15} aria-hidden />
              </a>
            ))}
          </div>
          {visible.length > limit ? <button type="button" className="kit-button kit-button--secondary" onClick={() => setLimit(limit + PAGE)}>{t('Load more')}</button> : null}
        </>
      )}
    </>
  );
}
