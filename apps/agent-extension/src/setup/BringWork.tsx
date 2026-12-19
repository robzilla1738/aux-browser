import '../settings/settings.css';
import {ChevronRight, CircleAlert} from 'lucide-react';
import {useEffect, useMemo, useState} from 'react';
import {ContinueHost} from '../continue/ContinueHost.tsx';
import type {Scan, ToolSummary} from '../continue/native-sessions.ts';
import {openContinueInAux} from '../continue/tools.ts';
import {ToolMark} from '../continue/ToolMark.tsx';
import {whenReachable} from '../chat/session/reach.ts';
import {Skeleton} from '../settings/kit/Kit.tsx';
import {auxAddress} from '../platform/pages.ts';
import {t} from '../strings/t.ts';
import {StepPage} from './Frame.tsx';
import type {StepProps} from './Steps.tsx';

/** What the step shows: the tools found, each with its line, whose words come with the code that reads them. */
type Found = Omit<Scan, 'tools'> & {tools: (ToolSummary & {line: string})[]};

export function BringWork({env, onNext, onBack}: StepProps) {
  const [accountId, setAccountId] = useState<number>();
  const [scan, setScan] = useState<Found | 'failed'>();
  const [continued, setContinued] = useState(0);
  useEffect(() => {
    let isCurrent = true;
    const read = async (): Promise<void> => {
      const {accountId: id} = await env.daemon.binding();
      if (!isCurrent) return;
      setAccountId(id);
      // The code that reads the tools loads with the first look, while the step shows its placeholders.
      const {nativeSessions, toolLine} = await import('../continue/native-sessions.ts');
      const found = await whenReachable(() => nativeSessions(env.daemon, id).scan(), (run, ms) => void (isCurrent && setTimeout(run, ms)));
      if (!isCurrent) return;
      setScan({...found, tools: found.tools.map(tool => ({...tool, line: toolLine(tool)}))});
      // The first look at every store takes a moment: the counts fill in as the daemon finds them.
      if (found.state === 'scanning') setTimeout(() => void read().catch(() => undefined), 1_000);
    };
    void read().catch(() => void (isCurrent && setScan('failed')));
    return () => void (isCurrent = false);
  }, [env]);
  const host = useMemo(() => accountId === undefined ? undefined : {
    daemon: env.daemon, accountId, toaster: env.toaster, opensChats: false,
    openChat: (chatId: string) => env.open(auxAddress(`/u/${accountId}/tasks/${encodeURIComponent(chatId)}`)),
    showChats: () => env.open(auxAddress(`/u/${accountId}/tasks/`)),
    onContinued: ({chats}: {chats: unknown[]}) => setContinued(count => count + chats.length),
  }, [env, accountId]);
  const tools = scan && scan !== 'failed' ? scan.tools : [];
  const hasSessions = tools.some(tool => tool.sessions > 0);
  const isLooking = scan === undefined || (scan !== 'failed' && scan.state === 'scanning' && !tools.length);
  const choose = () => openContinueInAux({});
  // While the first look runs, the sheet shows its own progress, so choosing is never held back.
  const offersChoice = !continued && (isLooking || hasSessions);
  const wayOn = offersChoice ? {label: t('Choose sessions…'), onPress: choose} : {label: t('Continue'), onPress: onNext};
  const subtitle = continued
    ? continued === 1 ? t('1 session is in Aux now, in the same session as before. Choose more, or go on.') : t('{1} sessions are in Aux now, each the same session as before. Choose more, or go on.', continued)
    : t('Sessions from your other coding tools can go on in Aux, as the same session. Nothing comes over until you choose it.');
  return (
    <StepPage hasMark={false} title={t('Bring your work')} subtitle={subtitle} onBack={onBack}
      others={continued ? [{label: t('Choose more…'), onPress: choose}] : offersChoice ? [{label: t('Later'), onPress: onNext}] : []} wayOn={wayOn}>
      <div className="setup-models">
        {isLooking ? (
          <div className="setup-models__list" aria-busy>
            {[0, 1, 2].map(index => <Skeleton key={index} width="100%" height={60} radius="calc(14px * var(--aux-corner-extent))" />)}
          </div>
        ) : scan === 'failed' ? (
          <p className="setup-bring__quiet">{t('Aux couldn’t look at your other tools just now. You can bring sessions over any time from a Project’s Chats.')}</p>
        ) : !tools.length ? (
          <p className="setup-bring__quiet">{t('No other coding tool has sessions on this Mac. Sessions you start in one later can come over from a Project’s Chats.')}</p>
        ) : (
          <div className="setup-models__list">
            {tools.map(tool => tool.error ? (
              <div key={tool.tool} className="setup-model setup-bring__row" data-unready>
                <ToolMark tool={tool.tool} size={28} />
                <span className="setup-model__text">
                  {tool.label}
                  <small>{tool.error.reason}</small>
                </span>
                <CircleAlert className="setup-model__more" size={16} strokeWidth={1.75} aria-hidden />
              </div>
            ) : (
              <button key={tool.tool} type="button" className="setup-model" onClick={() => openContinueInAux({tool: tool.tool})}>
                <ToolMark tool={tool.tool} size={28} />
                <span className="setup-model__text">
                  {tool.label}
                  <small>{tool.line}</small>
                </span>
                <ChevronRight className="setup-model__more" size={16} strokeWidth={1.75} aria-label={t('Choose sessions…')} />
              </button>
            ))}
          </div>
        )}
      </div>
      {host ? <ContinueHost host={host} /> : null}
    </StepPage>
  );
}
