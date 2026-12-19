import {Brain, CircleAlert, History, ListTodo} from 'lucide-react';
import {useContext, useEffect, useState, useSyncExternalStore, type ReactNode} from 'react';
import {McpAppChat} from '../mcp/mcp-context.ts';
import type {ToolStep} from '../rows.ts';
import type {LiveToolUpdate} from '../stream.ts';
import {fileLocation} from '../steps.ts';
import {faviconOf} from '../../platform/favicon.ts';
import {Favicon} from '../agent-tabs/Favicon.tsx';
import {t} from '../../strings/t.ts';
import {CommandView, DiffView, OutputView, ResultView} from './CodeViews.tsx';
import {normalFind} from './find.ts';
import {AuxCodeContext, statusOf, STATUS_WORDS} from './aux-code.ts';
import {WebLink} from './WebLink.tsx';
import {RowActionsContext} from './row-actions.ts';
import {hostOf, shellExitCode, stepErrorView, toolBody, visibleOutput, type Result, type StepErrorView} from './step-presentation.ts';

function ResultRows({results, icon}: {results: readonly Result[]; icon?: 'history'}) {
  return (
    <ul className="chat-detail__results">
      {results.map(result => (
        <li key={result.url}>
          <WebLink href={result.url} className="chat-detail__result">
            {icon === 'history' ? <History size={14} strokeWidth={1.75} aria-hidden /> : <Favicon source={faviconOf(result.url, 32)} size={14} />}
            <span className="chat-detail__title" title={result.title || result.url}>{result.title || result.url}</span>
            <span className="chat-detail__host" title={hostOf(result.url)}>{hostOf(result.url)}</span>
            {result.detail ? <span className="chat-detail__host chat-detail__metadata" title={result.detail}>{result.detail}</span> : null}
          </WebLink>
        </li>
      ))}
    </ul>
  );
}

/** A to-do update's summary, and where the frame can show the plan panel, the way to it. */
function PlanNote({text}: {text: string}) {
  const openPlan = useContext(RowActionsContext)?.openPlan;
  return (
    <p className="chat-detail__note">
      {text}
      {openPlan ? (
        <>
          {' '}
          <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill chat-detail__plan" onClick={openPlan}>
            <ListTodo size={14} strokeWidth={1.75} aria-hidden />
            {t('Show plan')}
          </button>
        </>
      ) : null}
    </p>
  );
}

type StepDetailProps = {step: ToolStep; find: string; command?: string};
const unwatched = () => () => {};

function ProgressNote({update}: {update: LiveToolUpdate}) {
  const {progress, total, message} = update.progress ?? {};
  const label = message || update.status || t('Running…');
  const count = progress !== undefined && total !== undefined ? t('{1}/{2}', progress, total) : progress;
  return <p role="status" className="chat-detail__note">{count === undefined ? label : t('{1} · {2}', label, count)}</p>;
}

function RunningDetail({step, find, command}: StepDetailProps) {
  const chat = useContext(McpAppChat);
  const readOutput = () => chat?.commandOutputs.get()[step.id];
  const readUpdate = () => chat?.toolUpdates.get()[step.id];
  const output = useSyncExternalStore(chat?.commandOutputs.subscribe ?? unwatched, readOutput, readOutput);
  const update = useSyncExternalStore(chat?.toolUpdates.subscribe ?? unwatched, readUpdate, readUpdate);
  useEffect(() => {
    chat?.subscribeOutput(step.id);
    return () => chat?.unsubscribeOutput(step.id);
  }, [chat, step.id]);

  const text = output?.data ?? update?.output;
  const progress = update?.status || update?.progress ? <ProgressNote update={update} /> : null;
  let body: ReactNode;
  if (command) body = <CommandView command={command} output={text ?? ''} find={find} isStreaming truncated={output?.truncated} />;
  else if (text || output?.truncated) body = <div className="chat-card"><OutputView text={text ?? ''} find={find} isStreaming truncated={output?.truncated} /></div>;
  else body = stepDetail(step, find);
  if (!body && !progress) return <p role="status" className="chat-detail__note">{t('Running…')}</p>;
  return <>{body}{progress}</>;
}

export function StepDetail(props: StepDetailProps) {
  return props.step.state === 'running' ? <RunningDetail {...props} /> : <>{stepDetail(props.step, props.find)}</>;
}

export function stepDetail(step: ToolStep, find: string): ReactNode {
  const body = toolBody(step);
  // Output the turn's page left out, read as the turn opens (sessions.toolOutput): its place is held until it arrives.
  if (step.result?.outputOmitted && (body.kind === 'none' || body.kind === 'output' || (body.kind === 'results' && !body.results.length) || (body.kind === 'chips' && !body.items.length))) {
    return (
      <div className="chat-card" role="status" aria-label={t('Loading…')}>
        <div className="chat-card__output" aria-hidden><span className="chat-draft__skeleton"><span /><span /><span /></span></div>
      </div>
    );
  }
  switch (body.kind) {
    case 'none':
      return null;
    case 'diff':
      return <DiffView diff={body.diff} path={body.path} locate={file => fileLocation(step, file)} />;
    case 'results':
      return <ResultRows results={body.results} {...(body.history ? {icon: 'history'} : {})} />;
    case 'note':
      return body.isPlan ? <PlanNote text={body.text} /> : <p className="chat-detail__note">{body.text}</p>;
    case 'chips':
      return (
        <ul className="chat-detail__chips">
          {body.items.map(({name, title}, index) => (
            <li key={index} className="chat-detail__chip" title={title}>
              <Brain size={12} strokeWidth={1.75} aria-hidden />{name}
            </li>
          ))}
        </ul>
      );
    case 'handoff':
      return (
        <div className="chat-card chat-handoff">
          <div className="chat-handoff__head">
            <p className="chat-handoff__title">{body.title}</p>
            <HandoffStatus taskId={body.taskId} />
          </div>
          {body.prompt ? <p className="chat-handoff__prompt">{body.prompt}</p> : null}
        </div>
      );
    case 'output':
      if (body.command !== undefined) return <CommandView command={body.command} output={body.text} isError={step.state === 'error' && shellExitCode(step) === undefined} find={find} />;
      if (step.state === 'error') return <StepError view={stepErrorView(step, body.text)} find={find} />;
      return <div className="chat-card"><ResultView text={body.text} find={find} /></div>;
  }
}

/** A failed step's error in words inside a compact card, with the full output expandable under Details when there is more. */
function StepError({view, find}: {view: StepErrorView; find: string}) {
  const [showsDetails, setShowsDetails] = useState(false);
  const isOpen = showsDetails || (view.hasMore && find !== '' && normalFind(visibleOutput(view.detail)).includes(find));
  return (
    <div className="chat-step-error">
      <div className="chat-step-error__head">
        <CircleAlert className="chat-step-error__icon" size={14} strokeWidth={1.75} aria-hidden />
        <p className="chat-step-error__words">{view.words}</p>
        {view.hasMore ? (
          <button type="button" className="chat-step-error__toggle" aria-expanded={isOpen} onClick={() => setShowsDetails(!isOpen)}>
            {isOpen ? t('Hide details') : t('Details')}
          </button>
        ) : null}
      </div>
      {isOpen ? (
        <div className="chat-step-error__details">
          <OutputView text={view.detail} find={find} />
        </div>
      ) : null}
    </div>
  );
}

/** The hand-off card's status (6.3): the agent's, from the page's Aux Code list; where the page has a side panel, a button showing them all. */
function HandoffStatus({taskId}: {taskId: string}) {
  const auxCode = useContext(AuxCodeContext);
  const agent = auxCode?.agents.find(each => each.id === taskId);
  if (!taskId || !auxCode) return null;
  const status = statusOf(agent);
  const words = STATUS_WORDS[status];
  return auxCode.showAll ? (
    <button type="button" className="chat-handoff__status" data-find-ignore data-status={status} title={t('Show all Aux Code agents')} onClick={auxCode.showAll}>
      {words}
    </button>
  ) : (
    <span className="chat-handoff__status" data-find-ignore data-status={status}>
      {words}
    </span>
  );
}
