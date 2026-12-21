import '../settings/settings.css';
import {ChevronRight, CircleAlert} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';
import {ContinueHost} from '../continue/ContinueHost.tsx';
import type {NativeSessions, Scan, ToolSummary} from '../continue/native-sessions.ts';
import type {ContinueRequest} from '../continue/tools.ts';
import {ToolMark} from '../continue/ToolMark.tsx';
import {isUnreachable} from '../platform/daemon.ts';
import {RETRY_MS} from '../chat/session/reach.ts';
import {StepStatus} from './StepStatus.tsx';
import {auxAddress} from '../platform/pages.ts';
import {t} from '../strings/t.ts';
import {StepPage} from './Frame.tsx';
import type {StepProps} from './Steps.tsx';

export function BringWork({env, onNext, onBack}: StepProps) {
  const [accountId, setAccountId] = useState<number>();
  const [scan, setScan] = useState<Pick<Scan, 'state' | 'isolated'> & {tools: (ToolSummary & {line: string})[]}>();
  const [request, setRequest] = useState<ContinueRequest>();
  const [continued, setContinued] = useState<ReadonlySet<string>>(new Set());
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<'waiting' | 'failed'>();
  // An earlier scan may predate the first session in a new tool. Only
  // existing stores have watchers, so refresh once when setup reaches here.
  const refresh = useRef(true);
  const retry = () => {
    refresh.current = true;
    setNotice(undefined);
    setScan(previous => ({state: 'scanning', tools: previous?.tools ?? []}));
    setAttempt(previous => previous + 1);
  };
  useEffect(() => {
    // The sheet follows the same catalog. Only the visible view polls it.
    if (request) return;
    const controller = new AbortController();
    const {signal} = controller;
    let timer: ReturnType<typeof setTimeout>;
    let api: NativeSessions | undefined;
    const readers = import('../continue/native-sessions.ts');
    const read = async (): Promise<void> => {
      try {
        const {nativeSessions, toolLine} = await readers;
        if (signal.aborted) return;
        if (!api) {
          const {accountId: id} = await env.daemon.binding(signal);
          if (signal.aborted) return;
          setAccountId(id);
          api = nativeSessions(env.daemon, id);
        }
        const found = await api.scan(refresh.current, signal);
        if (signal.aborted) return;
        refresh.current = false;
        setNotice(undefined);
        setScan({state: found.state, isolated: found.isolated, tools: found.tools.map(tool => ({...tool, line: toolLine(tool)}))});
        if (found.state === 'scanning') timer = setTimeout(read, 1_000);
      } catch (failure) {
        if (signal.aborted) return;
        if (!isUnreachable(failure)) return setNotice('failed');
        api = undefined;
        setNotice('waiting');
        timer = setTimeout(read, RETRY_MS);
      }
    };
    void read();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [env, attempt, request]);
  const host = useMemo(() => accountId === undefined ? undefined : {
    daemon: env.daemon, accountId, toaster: env.toaster, opensChats: false,
    openChat: (chatId: string) => env.open(auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(chatId)}`)),
    showChats: () => env.open(auxAddress(`/u/${accountId}/tasks/`)),
    onContinued: ({chats}: {chats: {chatId: string}[]}) =>
      setContinued(previous => new Set([...previous, ...chats.map(chat => chat.chatId)])),
  }, [env, accountId]);
  const tools = scan?.tools ?? [];
  const hasSessions = tools.some(tool => tool.sessions > 0);
  const scanning = !scan || scan.state === 'scanning';
  const choose = () => setRequest(current => current ?? {});
  const offersChoice = !continued.size && (hasSessions || (scanning && notice !== 'failed'));
  const wayOn = offersChoice ? {label: t('Choose sessions…'), isDisabled: !host || notice === 'waiting', onPress: choose} : {label: t('Continue'), onPress: onNext};
  const subtitle = continued.size
    ? continued.size === 1 ? t('1 session is in Aux now. Choose more, or go on.') : t('{1} sessions are in Aux now. Choose more, or go on.', continued.size)
    : t('Sessions from your other coding tools can go on in Aux, as the same session. Nothing comes over until you choose it.');
  return (
    <StepPage hasMark={false} title={t('Bring your work')} subtitle={subtitle} onBack={onBack}
      others={continued.size ? [{label: t('Choose more…'), onPress: choose}] : offersChoice ? [{label: t('Later'), onPress: onNext}] : []} wayOn={wayOn}>
      <div className="setup-models">
        {notice === 'failed' ? (
          <StepStatus message={t('Aux couldn’t look at your other tools just now. You can bring sessions over any time from a Project’s Chats.')} onRetry={retry} />
        ) : notice === 'waiting' ? (
          <StepStatus pending message={t('Reconnecting…')} onRetry={retry} />
        ) : scanning ? (
          <StepStatus pending message={tools.length ? t('Looking for more…') : t('Looking for sessions…')} />
        ) : !hasSessions && !tools.some(tool => tool.error) ? (
          <StepStatus message={scan?.isolated
            ? t('This preview uses a separate home folder. It can see installed tools, but your usual sessions are outside this folder.')
            : t('No saved sessions found. You can bring sessions into Aux later from a Project’s Chats.')} onRetry={retry} />
        ) : null}
        {tools.length ? (
          <div className="setup-models__list">
            {tools.map(tool => tool.error && !tool.sessions ? (
              <div key={tool.tool} className="setup-model setup-bring__row" data-unready>
                <ToolMark tool={tool.tool} size={28} />
                <span className="setup-model__text">
                  {tool.label}
                  <small>{tool.error.reason}</small>
                </span>
                <CircleAlert className="setup-model__more" size={16} strokeWidth={1.75} aria-hidden />
              </div>
            ) : (
              <button key={tool.tool} type="button" className="setup-model" onClick={() => setRequest({tool: tool.tool})}>
                <ToolMark tool={tool.tool} size={28} />
                <span className="setup-model__text">
                  {tool.label}
                  <small title={tool.error?.reason}>{tool.error ? t('{1} · Couldn’t refresh', tool.line) : tool.line}</small>
                </span>
                <ChevronRight className="setup-model__more" size={16} strokeWidth={1.75} aria-label={t('Choose sessions…')} />
              </button>
            ))}
          </div>
        ) : null}
        {!notice && !scanning && tools.some(tool => tool.error) ? (
          <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={retry}>{t('Retry')}</button>
        ) : null}
      </div>
      {host && request ? <ContinueHost host={host} initial={request} onClosed={() => setRequest(undefined)} /> : null}
    </StepPage>
  );
}
